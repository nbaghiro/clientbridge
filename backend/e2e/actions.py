"""Setup actions and checks for e2e cases that need the product's own code."""

import argparse
import asyncio
import hashlib
import hmac
import json
import os
import secrets
import sys
from collections.abc import Callable
from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

import boto3
import httpx
from botocore.config import Config
from botocore.exceptions import ClientError
from scripts.demo_context import (
    DEMO_IDS,
    DEMO_PASSWORD,
    FIXTURE_BUSINESS,
    demo_business,
    run_email,
    run_id,
)
from sqlalchemy import event, func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import ORMExecuteState, with_loader_criteria
from sqlalchemy.sql.base import ExecutableOption

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import SessionLocal, engine
from clientbridge.core.deps import Principal
from clientbridge.core.ids import new_id
from clientbridge.core.namespaces import confine_to_namespace
from clientbridge.core.scoping import scoped_delete
from clientbridge.core.zones import zone
from clientbridge.integrations.expo import expo_message, get_push_sender
from clientbridge.integrations.llm import (
    RedisSpendStore,
    get_language_model,
    get_spend_store,
    spend_month,
)
from clientbridge.integrations.locks import get_locks
from clientbridge.integrations.resend import ConsoleEmailSender, get_email_sender
from clientbridge.integrations.stripe import (
    STRIPE_API_VERSION,
    GatewayEvent,
    PlanSubscription,
    StripeGateway,
    StripeResource,
    SubscribedItem,
    get_payment_gateway,
)
from clientbridge.integrations.twilio import (
    ConsoleSmsSender,
    get_sms_sender,
    twilio_signature,
)
from clientbridge.models.assistant import Proposal
from clientbridge.models.billing import Invoice, Line, Order
from clientbridge.models.business import Business, Staff
from clientbridge.models.catalog import GiftCard, Item, Package, Subscription
from clientbridge.models.clients import Client, Subject
from clientbridge.models.documents import Form
from clientbridge.models.messaging import Broadcast, Delivery
from clientbridge.models.payments import Payment
from clientbridge.models.scheduling import Booking, Recurrence, Slot
from clientbridge.schemas.deliveries import PushDelivery
from clientbridge.services import ledger
from clientbridge.services.billing import sweep_overdue
from clientbridge.services.bookings import BookingService, settle_deposit
from clientbridge.services.deliveries import (
    DeliveryQueue,
    QueuedPush,
    delivery_key,
    send_queued,
)
from clientbridge.services.entitlements import run_expiry_sweeps
from clientbridge.services.forms import run_intake_forms
from clientbridge.services.messaging import run_due_broadcasts
from clientbridge.services.notifications import Notifier
from clientbridge.services.payments import apply_stripe_event, sync_order
from clientbridge.services.plans import (
    PLAN_PRICES,
    apply_plan_subscription,
    run_trial_reminders,
)
from clientbridge.services.playbooks import run_playbooks
from clientbridge.services.reports import add_months, period_of
from clientbridge.services.tax import TaxResult
from e2e.model import FAULTS, fail_next


async def stand_in(business_id: str, status: str) -> dict[str, object]:
    settings = get_settings()
    if settings.env != "dev" or urlparse(settings.smtp_url or "").hostname not in (
        "localhost",
        "127.0.0.1",
        "mailpit",
    ):
        raise RuntimeError("e2e requires dev settings and a local SMTP sink")
    if business_id in {*DEMO_IDS, *map(run_id, DEMO_IDS)}:
        raise RuntimeError("only a business the run created can stand in for a plan")
    async with SessionLocal() as db:
        business = await db.scalar(
            select(Business).where(Business.id == business_id).with_for_update()
        )
        if (
            business is None
            or business.stripe_subscription_id is not None
            or business.created_at < clock.now() - timedelta(hours=2)
        ):
            raise RuntimeError("the business is not one this run signed up without a plan")
        team = PLAN_PRICES["team_month"]
        changed = apply_plan_subscription(
            business,
            PlanSubscription(
                id=f"sub_e2e_{business_id}",
                status=status,
                customer_account=None,
                business_id=business_id,
                items=(SubscribedItem(team.product, team.interval, 1),),
                cancel_at_period_end=False,
                trial_end=None,
            ),
        )
        await db.commit()
        return {"plan_status": business.plan_status, "plan": business.plan, "changed": changed}


async def plan_main(argv: list[str]) -> None:
    """Stand in for Stripe's plan subscription on a run-owned business, through its mirror."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions plan")
    parser.add_argument("business_id")
    parser.add_argument("status", choices=("active", "canceled"))
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await stand_in(args.business_id, args.status)))
    finally:
        await engine.dispose()


_OWNED = (
    "SELECT b.id FROM businesses b WHERE b.id = :business AND b.plan_status = 'trialing' "
    "AND b.stripe_subscription_id IS NULL AND b.created_at > now() - interval '2 hours' "
    "AND (SELECT count(*) FROM staff s WHERE s.business_id = b.id AND s.status = 'active') = 1 "
    "AND EXISTS (SELECT 1 FROM staff s JOIN users u ON u.id = s.user_id "
    "WHERE s.business_id = b.id AND s.role = 'owner' AND s.status = 'active' "
    "AND lower(u.email) = lower(:owner))"
)


async def end_trial(business_id: str, owner: str, hours_left: int) -> dict[str, object]:
    settings = get_settings()
    if settings.env != "dev" or urlparse(settings.smtp_url or "").hostname not in (
        "localhost",
        "127.0.0.1",
        "mailpit",
    ):
        raise RuntimeError("e2e requires dev settings and a local SMTP sink")
    params = {"business": business_id, "owner": owner}
    async with engine.begin() as db:
        if await db.scalar(text(_OWNED), params) is None:
            raise RuntimeError("the business is not a fresh trial this case signed up")
        ended = await db.execute(
            text(
                "UPDATE businesses SET trial_ends_at = now() + make_interval(hours => :left) "
                "- interval '1 second' WHERE id = :business "
                "RETURNING id, plan_status, trial_ends_at < now() AS lapsed"
            ),
            {**params, "left": hours_left},
        )
        return dict(ended.mappings().one())


async def trial_clock_main(argv: list[str]) -> None:
    """End a case's own trial, or leave it the hours given, so a lapse needs no clock change."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions trial-clock")
    parser.add_argument("business_id")
    parser.add_argument("owner_email")
    parser.add_argument("--hours-left", type=int, default=0)
    args = parser.parse_args(argv)
    try:
        ended = await end_trial(args.business_id, args.owner_email, args.hours_left)
        print(json.dumps(ended))
    finally:
        await engine.dispose()


# what Stripe would report, for a lane with no Stripe keys: (charges, payouts, requirements)
ACCOUNT_STATES: dict[str, tuple[bool, bool, dict[str, object]]] = {
    "paused": (True, False, {"past_due": ["external_account"]}),
    "due": (
        True,
        True,
        {
            "currently_due": ["identity.individual.id_numbers"],
            "requirement_errors": [
                {
                    "requirement": "identity.individual.id_numbers",
                    "code": "verification_failed_id_number_match",
                }
            ],
        },
    ),
    "declined": (True, False, {"bank_errored": True}),
    "foreign": (True, True, {"foreign_bank": True}),
    "ready": (True, True, {}),
}


async def payment_account(state: str) -> dict[str, object]:
    """Put the run's demo business in a payment account state, as its Stripe events would."""
    charges, payouts, requirements = ACCOUNT_STATES[state]
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS or get_settings().stripe_secret_key:
        raise RuntimeError("only a run's own business on a lane without Stripe keys")
    async with SessionLocal() as db:
        business = await db.get(Business, business_id, with_for_update=True)
        if business is None:
            raise RuntimeError("the run's demo business is missing")
        business.stripe_charges_enabled = charges
        business.stripe_payouts_enabled = payouts
        business.stripe_requirements = {
            **business.stripe_requirements,
            "currently_due": [],
            "past_due": [],
            "requirement_errors": [],
            "current_deadline": None,
            "payouts_hold": None,
            "bank_errored": False,
            "foreign_bank": False,
            **requirements,
        }
        await db.commit()
        return {"business": business_id, "state": state}


async def overdue_sweep(invoice_id: str) -> dict[str, object]:
    """The 7 a.m. overdue sweep for one invoice of the run's business, and no other test's."""
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS:
        raise RuntimeError("only a run's own business")
    async with SessionLocal() as db:
        swept = await sweep_overdue(db, business_id, clock.now(), invoice_id=invoice_id)
        await send_queued(db, get_email_sender(), get_sms_sender(), get_push_sender())
        return {"swept": swept}


async def card_attempt(invoice_id: str, state: str) -> dict[str, object]:
    """A client's card payment the lane's absent Stripe would hold open, or close it again."""
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS or get_settings().stripe_secret_key:
        raise RuntimeError("only a run's own business on a lane without Stripe keys")
    async with SessionLocal() as db:
        invoice = await db.get(Invoice, invoice_id)
        if invoice is None or invoice.business_id != business_id:
            raise RuntimeError("the invoice isn't the run's")
        if state == "open":
            db.add(
                Payment(
                    id=new_id("payment"),
                    business_id=business_id,
                    client_id=invoice.client_id,
                    kind="payment",
                    invoice_id=invoice.id,
                    amount_cents=invoice.total_cents,
                    currency=invoice.currency,
                    method="card",
                    provider="stripe",
                    provider_ref=f"pi_lane_{invoice.id}",
                    status="pending",
                )
            )
        else:
            await db.execute(
                update(Payment)
                .where(Payment.invoice_id == invoice.id, Payment.status == "pending")
                .values(status="failed")
            )
        await db.commit()
        return {"invoice": invoice.id, "state": state}


DISPUTE_FEE = 1500
DISPUTE_STEPS = ("card-paid", "inquiry", "escalate", "lose", "win")


def _dispute_object(
    key: str, amount: int, currency: str, step: str
) -> tuple[str, dict[str, object]]:
    """Stripe's dispute on a lane card payment, as each step's event carries it."""
    withdrawn = {"amount": -amount, "fee": DISPUTE_FEE, "net": -amount - DISPUTE_FEE}
    reinstated = {"amount": amount, "fee": 0, "net": amount}
    event, status, reason, moves = {
        "inquiry": ("charge.dispute.created", "warning_needs_response", "general", []),
        "escalate": ("charge.dispute.updated", "needs_response", "fraudulent", [withdrawn]),
        "lose": ("charge.dispute.closed", "lost", "fraudulent", [withdrawn]),
        "win": ("charge.dispute.closed", "won", "fraudulent", [withdrawn, reinstated]),
    }[step]
    return event, {
        "id": f"du_lane_{key}",
        "object": "dispute",
        "payment_intent": f"pi_lane_{key}",
        "amount": amount,
        "currency": currency.lower(),
        "status": status,
        "reason": reason,
        "evidence_details": {"due_by": int((clock.now() + timedelta(days=7)).timestamp())},
        "balance_transactions": moves,
    }


class _LaneGateway(StripeGateway):
    """The lane has no Stripe, so reading back the dispute it delivers returns that dispute."""

    def __init__(self, dispute: dict[str, object]) -> None:
        s = get_settings()
        super().__init__(
            s.stripe_secret_key,
            s.stripe_webhook_secret,
            s.stripe_connect_country,
            s.stripe_thin_webhook_secret,
            s.stripe_platform_webhook_secret,
            s.stripe_portal_configuration,
            s.stripe_api_base,
        )
        self._dispute = dispute

    async def retrieve(
        self, account_id: str | None, resource: StripeResource, identity: str
    ) -> dict[str, object]:
        if resource == "dispute" and identity == self._dispute["id"]:
            return self._dispute
        return await super().retrieve(account_id, resource, identity)


async def _apply_dispute(
    db: AsyncSession, key: str, amount: int, currency: str, step: str
) -> str | None:
    """Delivers the step's dispute event as the lane's absent Stripe would, and its alerts."""
    kind, dispute = _dispute_object(key, amount, currency, step)
    event = GatewayEvent(
        id=f"evt_lane_{step}_{key}",
        type=kind,
        data=dispute,
        created=clock.now(),
        api_version=STRIPE_API_VERSION,
    )
    await apply_stripe_event(db, _LaneGateway(dispute), event)
    await send_queued(db, get_email_sender(), get_sms_sender(), get_push_sender())
    return await db.scalar(
        select(Payment.dispute_status).where(Payment.provider_ref == f"pi_lane_{key}")
    )


def _lane_business() -> str:
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS or get_settings().stripe_secret_key:
        raise RuntimeError("only a run's own business on a lane without Stripe keys")
    return business_id


async def card_dispute(invoice_id: str, step: str) -> dict[str, object]:
    """A card payment on the invoice, then the bank's inquiry, dispute and verdict on it."""
    if get_settings().stripe_secret_key:
        raise RuntimeError("only on a lane without Stripe keys")
    _run_namespace(invoice_id)
    async with SessionLocal() as db:
        invoice = await db.get(Invoice, invoice_id)
        if invoice is None or not _fresh(invoice.created_at):
            raise RuntimeError("only an invoice this case made")
        business_id = invoice.business_id
        if step == "card-paid":
            payment = _lane_card_payment(business_id, invoice.client_id, invoice.total_cents)
            payment.invoice_id = invoice.id
            payment.provider_ref = f"pi_lane_{invoice.id}"
            db.add(payment)
            await db.flush()
            await ledger.post_payment(db, payment)
            await db.commit()
            return {"invoice": invoice.id, "payment": payment.id}
        status = await _apply_dispute(db, invoice.id, invoice.total_cents, invoice.currency, step)
        return {"invoice": invoice.id, "dispute_status": status}


def _lane_card_payment(business_id: str, client_id: str | None, amount: int) -> Payment:
    payment_id = new_id("payment")
    return Payment(
        id=payment_id,
        business_id=business_id,
        client_id=client_id,
        kind="payment",
        amount_cents=amount,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref=f"pi_lane_{payment_id}",
        status="succeeded",
        paid_at=clock.now(),
    )


ENTITLEMENT_STEPS = ("card-gift-card", "card-package", *DISPUTE_STEPS[1:])


async def _lane_purchase(db: AsyncSession, business_id: str, target: str) -> Payment | None:
    """The charge a step names: its payment id, a gift card's code, or a client's package."""
    paid = await db.get(Payment, target)
    if paid is not None:
        return paid
    payment_id = await db.scalar(
        select(GiftCard.payment_id).where(
            GiftCard.business_id == business_id, GiftCard.code == target.upper()
        )
    ) or await db.scalar(
        select(Package.payment_id)
        .where(Package.business_id == business_id, Package.client_id == target)
        .order_by(Package.created_at.desc())
        .limit(1)
    )
    return None if payment_id is None else await db.get(Payment, payment_id)


async def card_entitlement(
    step: str, target: str, extra: str | None, code: str | None = None
) -> dict[str, object]:
    """A gift card or package bought by card for a case's client, then a dispute on that charge."""
    business_id = _lane_business()
    async with SessionLocal() as db:
        if step in ("card-gift-card", "card-package"):
            client = await db.get(Client, target)
            if client is None or client.business_id != business_id or not _fresh(client.created_at):
                raise RuntimeError("only a client this case made")
            if step == "card-gift-card":
                payment = _lane_card_payment(business_id, client.id, int(extra or "5000"))
                db.add(payment)
                await db.flush()
                card = GiftCard(
                    id=new_id("gift_card"),
                    business_id=business_id,
                    code=(code or f"LANE{secrets.token_hex(4)}").upper(),
                    initial_cents=payment.amount_cents,
                    purchaser_client_id=client.id,
                    status="active",
                    payment_id=payment.id,
                )
                db.add(card)
                await db.flush()
                await ledger.post_payment(db, payment)
                await db.commit()
                return {"gift_card": card.id, "code": card.code, "payment": payment.id}
            item = await db.get(Item, extra or "")
            if item is None or item.business_id != business_id or item.kind != "package":
                raise RuntimeError("only a package item of the run's business")
            payment = _lane_card_payment(business_id, client.id, item.price_cents)
            db.add(payment)
            await db.flush()
            package = Package(
                id=new_id("package"),
                business_id=business_id,
                client_id=client.id,
                item_id=item.id,
                sessions_total=item.session_count or 1,
                status="active",
                payment_id=payment.id,
                expires_at=(
                    clock.now() + timedelta(days=item.validity_days) if item.validity_days else None
                ),
            )
            db.add(package)
            await db.flush()
            await ledger.post_payment(db, payment)
            await db.commit()
            return {"package": package.id, "payment": payment.id}
        paid = await _lane_purchase(db, business_id, target)
        if paid is None or paid.business_id != business_id or not _fresh(paid.created_at):
            raise RuntimeError("only a purchase this case made")
        status = await _apply_dispute(db, paid.id, paid.amount_cents, paid.currency, step)
        return {"payment": paid.id, "dispute_status": status}


def entitlement_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions entitlement")
    parser.add_argument("action", choices=ENTITLEMENT_STEPS)
    parser.add_argument("target")
    parser.add_argument("extra", nargs="?")
    parser.add_argument("code", nargs="?")
    args = parser.parse_args(argv)
    done = card_entitlement(args.action, args.target, args.extra, args.code)
    print(json.dumps(asyncio.run(done)))


async def card_deposit(booking_id: str) -> dict[str, object]:
    """A visit's deposit paid by card, booked as the lane's absent Stripe would confirm it."""
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS or get_settings().stripe_secret_key:
        raise RuntimeError("only a run's own business on a lane without Stripe keys")
    async with SessionLocal() as db:
        booking = await db.get(Booking, booking_id, with_for_update=True)
        if (
            booking is None
            or booking.business_id != business_id
            or booking.deposit_status != "pending"
            or booking.deposit_amount_cents <= 0
            or not _fresh(booking.created_at)
        ):
            raise RuntimeError("only a pending deposit on a visit this case booked")
        payment = Payment(
            id=new_id("payment"),
            business_id=business_id,
            client_id=booking.client_id,
            kind="deposit",
            booking_id=booking.id,
            amount_cents=booking.deposit_amount_cents,
            currency=ledger.BUSINESS_CURRENCY,
            method="card",
            provider="stripe",
            provider_ref=f"pi_lane_{booking.id}",
            status="succeeded",
            paid_at=clock.now(),
        )
        db.add(payment)
        await db.flush()
        await ledger.post_payment(db, payment)
        await settle_deposit(db, get_payment_gateway(), booking.id)
        await db.commit()
        return {"booking": booking.id, "deposit_status": booking.deposit_status}


async def card_pickup(order_id: str) -> dict[str, object]:
    """A desk order turned into a shop order the lane's absent Stripe confirmed as paid."""
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS or get_settings().stripe_secret_key:
        raise RuntimeError("only a run's own business on a lane without Stripe keys")
    async with SessionLocal() as db:
        order = await db.get(Order, order_id, with_for_update=True)
        paid = await db.scalar(select(func.count(Payment.id)).where(Payment.order_id == order_id))
        if (
            order is None
            or order.business_id != business_id
            or order.source != "pos"
            or order.status != "open"
            or order.client_id is None
            or paid
            or not _fresh(order.created_at)
        ):
            raise RuntimeError("only an unpaid desk order this case opened")
        order.source = "online"
        order.status_token = secrets.token_urlsafe(32)
        await db.execute(update(Line).where(Line.order_id == order.id).values(for_pickup=True))
        payment = Payment(
            id=new_id("payment"),
            business_id=business_id,
            client_id=order.client_id,
            kind="payment",
            order_id=order.id,
            amount_cents=order.total_cents,
            currency=order.currency,
            method="card",
            provider="stripe",
            provider_ref=f"pi_lane_{order.id}",
            status="succeeded",
            paid_at=clock.now(),
        )
        db.add(payment)
        await db.flush()
        await ledger.post_payment(db, payment)
        await sync_order(db, order.id)
        await db.commit()
        return {"order": order.id, "pickup_status": order.pickup_status}


def card_paid_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions card-paid")
    parser.add_argument("kind", choices=("deposit", "pickup"))
    parser.add_argument("id")
    args = parser.parse_args(argv)
    paid = card_deposit if args.kind == "deposit" else card_pickup
    print(json.dumps(asyncio.run(paid(args.id))))


def billing_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions billing")
    disputes = tuple(f"dispute-{step}" for step in DISPUTE_STEPS)
    parser.add_argument("action", choices=("overdue-sweep", "card-open", "card-close", *disputes))
    parser.add_argument("invoice_id")
    args = parser.parse_args(argv)
    if args.action == "overdue-sweep":
        print(json.dumps(asyncio.run(overdue_sweep(args.invoice_id))))
    elif args.action in disputes:
        step = args.action.removeprefix("dispute-")
        print(json.dumps(asyncio.run(card_dispute(args.invoice_id, step))))
    else:
        state = "open" if args.action == "card-open" else "close"
        print(json.dumps(asyncio.run(card_attempt(args.invoice_id, state))))


def payment_account_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions payment-account")
    parser.add_argument("state", choices=sorted(ACCOUNT_STATES))
    args = parser.parse_args(argv)
    print(json.dumps(asyncio.run(payment_account(args.state))))


async def queued_push(key: str, phone: str) -> dict[str, object]:
    """The push the app queued for a phone under a delivery key, as Expo takes it."""
    namespace = _run_namespace(key)
    async with SessionLocal() as db:
        _confine(db, namespace)
        rows = await db.scalars(
            select(Delivery)
            .where(
                Delivery.key.startswith(f"{key}:", autoescape=True),
                Delivery.payload["channel"].astext == "push",
            )
            .order_by(Delivery.id)
        )
        for row in rows:
            push = PushDelivery.model_validate(row.payload).message
            if phone in push.tokens:
                return expo_message(push, phone)
    raise RuntimeError(f"no push was queued under {key} for {phone}")


async def order_alert(number: int) -> dict[str, object]:
    """Queues staff's push for a seeded paid online order, as its payment settling does."""
    business_id = run_id(FIXTURE_BUSINESS)
    if business_id == FIXTURE_BUSINESS:
        raise RuntimeError("only a run's own business")
    async with SessionLocal() as db:
        order, payment = (
            await db.execute(
                select(Order.id, Payment.id)
                .join(Payment, Payment.order_id == Order.id)
                .where(
                    Order.business_id == business_id,
                    Order.number == number,
                    Order.source == "online",
                    Payment.kind == "payment",
                    Payment.status == "succeeded",
                )
            )
        ).one()
        queue = DeliveryQueue(db, delivery_key("order-alert", order), business_id)
        notifier = Notifier(
            ConsoleEmailSender(), ConsoleSmsSender(), QueuedPush(queue), raise_errors=True
        )
        await notifier.on_payment_succeeded(db, payment)
        await db.commit()
        return {"order": order}


def order_alert_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions order-alert")
    parser.add_argument("number", type=int)
    print(json.dumps(asyncio.run(order_alert(parser.parse_args(argv).number))))


def native_push_main(argv: list[str]) -> None:
    """A queued push, as the app hands it to Expo."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions native-push")
    parser.add_argument("key")
    parser.add_argument("phone")
    args = parser.parse_args(argv)
    print(json.dumps(asyncio.run(queued_push(args.key, args.phone))))


Row = dict[str, object]


def _plain(row: Row) -> Row:
    return {key: v.isoformat() if isinstance(v, datetime) else v for key, v in row.items()}


async def _rows(query: str, params: dict[str, object]) -> list[Row]:
    async with engine.connect() as db:
        await db.execute(text("SET TRANSACTION READ ONLY"))
        rows = await db.execute(text(query), params)
        return [_plain(dict(row)) for row in rows.mappings()]


async def clients(ids: list[str]) -> Row:
    params: dict[str, object] = {"ids": ids}
    messages = "SELECT id FROM threads WHERE client_id = ANY(:ids)"
    return {
        "threads": await _rows(
            "SELECT id, business_id, client_id, status FROM threads "
            "WHERE client_id = ANY(:ids) ORDER BY client_id",
            params,
        ),
        "messages": await _rows(
            "SELECT m.id, m.business_id, t.client_id, m.direction, m.body, m.status, "
            "m.provider_ref, m.sent_by, m.broadcast_id FROM messages m "
            f"JOIN threads t ON t.id = m.thread_id WHERE m.thread_id IN ({messages}) "
            "ORDER BY m.created_at, m.id",
            params,
        ),
        "consents": await _rows(
            "SELECT business_id, client_id, status, source, recorded_by FROM consents "
            "WHERE client_id = ANY(:ids) ORDER BY created_at, id",
            params,
        ),
    }


async def webhooks(ids: list[str]) -> Row:
    return {
        "webhooks": await _rows(
            "SELECT id, provider, event, status, payload FROM webhooks "
            "WHERE id = ANY(:ids) ORDER BY id",
            {"ids": ids},
        )
    }


async def deliveries(prefix: str) -> Row:
    return {
        "deliveries": await _rows(
            "SELECT id, business_id, state, error, payload->>'channel' AS channel, "
            "payload->'message'->>'to' AS recipient, payload->'message'->>'subject' AS subject, "
            "payload->'message'->>'from_number' AS from_number, created_at FROM deliveries "
            "WHERE starts_with(key, :prefix) ORDER BY payload->>'channel', id",
            {"prefix": prefix},
        )
    }


async def broadcasts(ids: list[str]) -> Row:
    params: dict[str, object] = {"ids": ids}
    return {
        "broadcasts": await _rows(
            "SELECT id, business_id, name, status, scheduled_at, recipient_count, "
            "excluded_count FROM broadcasts WHERE id = ANY(:ids) ORDER BY id",
            params,
        ),
        "messages": await _rows(
            "SELECT id, broadcast_id, status FROM messages WHERE broadcast_id = ANY(:ids) "
            "ORDER BY id",
            params,
        ),
        "audits": await _rows(
            "SELECT action, entity_id, performed_by FROM audits WHERE entity_id = ANY(:ids) "
            "ORDER BY created_at, id",
            params,
        ),
    }


async def plan(business_id: str) -> Row:
    params: dict[str, object] = {"business": business_id}
    [business] = await _rows(
        "SELECT id, plan, plan_status, trial_ends_at, stripe_account_id, stripe_subscription_id "
        "FROM businesses WHERE id = :business",
        params,
    )
    return {
        "business": business,
        "staff": await _rows(
            "SELECT s.id, s.role, s.status, s.invited_at IS NOT NULL AS invited, "
            "COALESCE(u.email, s.invite_email) AS email FROM staff s "
            "LEFT JOIN users u ON u.id = s.user_id "
            "WHERE s.business_id = :business ORDER BY s.created_at, s.id",
            params,
        ),
        "audits": await _rows(
            "SELECT action, entity_type, performed_by FROM audits WHERE business_id = :business "
            "AND (action LIKE 'plan.%' OR action LIKE 'connect.%') ORDER BY created_at, id",
            params,
        ),
    }


async def outreach_main(argv: list[str]) -> None:
    """Observe owned threads, consents, callbacks, deliveries, broadcasts and plan state."""
    settings = get_settings()
    if settings.env != "dev" or urlparse(settings.smtp_url or "").hostname not in (
        "localhost",
        "127.0.0.1",
        "mailpit",
    ):
        raise RuntimeError("e2e requires dev settings and a local SMTP sink")
    parser = argparse.ArgumentParser(prog="python -m e2e.actions outreach")
    parser.add_argument("kind", choices=("clients", "webhooks", "deliveries", "broadcasts", "plan"))
    parser.add_argument("ids", nargs="+")
    args = parser.parse_args(argv)
    ids = list(args.ids)
    try:
        if args.kind == "clients":
            result = await clients(ids)
        elif args.kind == "webhooks":
            result = await webhooks(ids)
        elif args.kind == "deliveries":
            result = await deliveries(ids[0])
        elif args.kind == "broadcasts":
            result = await broadcasts(ids)
        else:
            result = await plan(ids[0])
        print(json.dumps(result))
    finally:
        await engine.dispose()


async def file_evidence(client_id: str) -> list[dict[str, object]]:
    async with engine.connect() as db:
        await db.execute(text("SET TRANSACTION READ ONLY"))
        rows = await db.execute(
            text(
                "SELECT id, business_id, parent_id, content_type, size, uploaded_at, s3_key "
                "FROM files WHERE parent_type = 'client' AND parent_id = :client "
                "AND purpose = 'photo' ORDER BY id"
            ),
            {"client": client_id},
        )
        files = [dict(row) for row in rows.mappings()]
    settings = get_settings()
    storage = boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        aws_access_key_id=settings.s3_access_key,
        aws_secret_access_key=settings.s3_secret_key,
        region_name=settings.s3_region,
        config=Config(response_checksum_validation="when_required"),
    )
    for file in files:
        try:
            response = storage.get_object(Bucket=settings.s3_bucket, Key=str(file.pop("s3_key")))
            with response["Body"] as stream:
                body = stream.read()
            file["storage"] = {"size": len(body), "sha256": hashlib.sha256(body).hexdigest()}
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {"NoSuchKey", "404"}:
                raise
            file["storage"] = None
    return files


async def files_main(argv: list[str]) -> None:
    """Read committed client-photo rows and independently hash their stored bytes."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions files")
    parser.add_argument("client_id")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await file_evidence(args.client_id), default=str))
    finally:
        await engine.dispose()


async def client_notes(client_id: str) -> list[dict[str, object]]:
    async with engine.connect() as db:
        await db.execute(text("SET TRANSACTION READ ONLY"))
        rows = await db.execute(
            text(
                "SELECT n.id, n.parent_type, n.body, n.pinned, n.created_by FROM notes n "
                "WHERE (n.parent_type = 'client' AND n.parent_id = :client) "
                "OR (n.parent_type = 'booking' AND n.parent_id IN "
                "(SELECT b.id FROM bookings b WHERE b.client_id = :client)) ORDER BY n.id"
            ),
            {"client": client_id},
        )
        return [dict(row) for row in rows.mappings()]


def notes_main(argv: list[str]) -> None:
    """Read a client's and their visits' committed notes, as another device would see them."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions notes")
    parser.add_argument("client_id")
    args = parser.parse_args(argv)
    print(json.dumps(asyncio.run(client_notes(args.client_id))))


PORTRAIT = (
    Path(__file__).resolve().parents[1] / "scripts" / "demo_assets" / "face_cl_regular_15.jpg"
)


async def client_photo(client_id: str, file_id: str | None, upload_url: str | None) -> Row:
    """Upload a client photo as the web does: start it, or send its bytes and confirm it."""
    picture = PORTRAIT.read_bytes()
    async with httpx.AsyncClient(base_url=os.environ["API_URL"], timeout=30) as http:
        owner = run_email(demo_business(FIXTURE_BUSINESS).owner_login)
        http.headers["X-Session-Token"] = await sign_in(http, email=owner, password=DEMO_PASSWORD)
        http.headers["X-Business-Id"] = run_id(FIXTURE_BUSINESS)
        if file_id is None or upload_url is None:
            started = await http.post(
                "/v1/files",
                json={
                    "parent_type": "client",
                    "parent_id": client_id,
                    "purpose": "photo",
                    "content_type": "image/jpeg",
                    "size": len(picture),
                },
            )
            started.raise_for_status()
            body = started.json()
            return {"id": body["file"]["id"], "upload_url": body["upload_url"]}
        async with httpx.AsyncClient(timeout=30) as storage:
            stored = await storage.put(
                upload_url, content=picture, headers={"Content-Type": "image/jpeg"}
            )
        stored.raise_for_status()
        confirmed = await http.post(f"/v1/files/{file_id}/complete", json={})
        confirmed.raise_for_status()
        return {"id": file_id}


def client_photo_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions client-photo")
    parser.add_argument("client_id")
    parser.add_argument("file_id", nargs="?")
    parser.add_argument("upload_url", nargs="?")
    args = parser.parse_args(argv)
    print(json.dumps(asyncio.run(client_photo(args.client_id, args.file_id, args.upload_url))))


async def text_in(phone: str, words: str, business_id: str | None = None) -> None:
    """A text from phone to the fixture's or a case business's number, signed as Twilio signs it."""
    if business_id is not None:
        _run_namespace(business_id)
    async with SessionLocal() as db:
        number = await db.scalar(
            select(Business.sms_number).where(
                Business.id == (business_id or run_id(FIXTURE_BUSINESS))
            )
        )
    if number is None:
        raise RuntimeError("the business has no texting number")
    settings = get_settings()
    form = [
        ("From", phone),
        ("To", number),
        ("Body", words),
        ("MessageSid", f"SM{secrets.token_hex(16)}"),
    ]
    url = f"{settings.api_base_url.rstrip('/')}/webhooks/sms"
    signature = twilio_signature(settings.twilio_auth_token, url, form)
    async with httpx.AsyncClient(base_url=os.environ["API_URL"], timeout=30) as http:
        sent = await http.post(
            "/webhooks/sms", data=dict(form), headers={"X-Twilio-Signature": signature}
        )
    sent.raise_for_status()


def text_in_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions text-in")
    parser.add_argument("phone")
    parser.add_argument("words")
    parser.add_argument("--to", help="a business the case opened, rather than the fixture's")
    args = parser.parse_args(argv)
    asyncio.run(text_in(args.phone, args.words, args.to))


def _run_namespace(*ids: str) -> str:
    settings = get_settings()
    if settings.env != "dev" or urlparse(settings.smtp_url or "").hostname not in (
        "localhost",
        "127.0.0.1",
        "mailpit",
    ):
        raise RuntimeError("e2e requires dev settings and a local SMTP sink")
    namespace = settings.run_namespace
    if not namespace or not all(id_.endswith(namespace) for id_ in ids):
        raise RuntimeError("only rows a run created, inside the run's namespace")
    return namespace


def _confine(db: AsyncSession, namespace: str, *only: ExecutableOption) -> None:
    """As the run's worker sees the tier, narrowed further to the rows a case owns."""
    confine_to_namespace(namespace, db.sync_session)

    def narrow(state: ORMExecuteState) -> None:
        if state.is_select or state.is_update or state.is_delete:
            state.statement = state.statement.options(*only)

    event.listen(db.sync_session, "do_orm_execute", narrow)


def _fresh(created_at: datetime) -> bool:
    return created_at > clock.now() - timedelta(hours=2)


async def expiry(offset: int, ids: list[str], sweeps: int) -> Row:
    namespace = _run_namespace(*ids)
    cards = [id_ for id_ in ids if id_.startswith("gc_")]
    packages = [id_ for id_ in ids if id_.startswith("pkg_")]
    if len(cards) + len(packages) != len(ids):
        raise RuntimeError("expiry takes gift card and package ids")
    async with SessionLocal() as db:
        _confine(
            db,
            namespace,
            with_loader_criteria(GiftCard, GiftCard.id.in_(cards)),
            with_loader_criteria(Package, Package.id.in_(packages)),
        )
        owned: list[GiftCard | Package] = [
            *(await db.execute(select(GiftCard).with_for_update())).scalars(),
            *(await db.execute(select(Package).with_for_update())).scalars(),
        ]
        if len(owned) != len(ids) or any(
            row.status != "active" or not _fresh(row.created_at) for row in owned
        ):
            raise RuntimeError("only active gift cards and packages this case sold")
        expires_at = clock.now() + timedelta(seconds=offset)
        for row in owned:
            row.expires_at = expires_at
        await db.commit()
        swept = [await run_expiry_sweeps(db, clock.now()) for _ in range(sweeps)]
    rows = await _rows(
        "SELECT id, status FROM gift_cards WHERE id = ANY(:ids) "
        "UNION ALL SELECT id, status FROM packages WHERE id = ANY(:ids) ORDER BY id",
        {"ids": ids},
    )
    breakage = await _rows(
        "SELECT e.subject_id, a.category, e.amount_cents FROM entries e "
        "JOIN accounts a ON a.id = e.account_id "
        "WHERE e.event = 'breakage' AND e.subject_id = ANY(:ids) ORDER BY e.subject_id, e.leg",
        {"ids": ids},
    )
    return {
        "swept": swept,
        "expires_at": expires_at.isoformat(),
        "rows": rows,
        "breakage": breakage,
    }


async def expiry_main(argv: list[str]) -> None:
    """Move expiry for gift cards and packages a case sold, then sweep `--sweeps` times (twice)."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions expiry")
    parser.add_argument("offset", type=int, help="seconds from now; negative has passed")
    parser.add_argument("ids", nargs="+")
    parser.add_argument("--sweeps", type=int, default=2)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await expiry(args.offset, list(args.ids), args.sweeps)))
    finally:
        await engine.dispose()


_PLAN_NOTICES = (
    "SELECT count(*) FROM deliveries WHERE business_id = :business "
    "AND (key LIKE 'trial:%' OR key LIKE 'plan-lapsed:%')"
)


async def trial_reminders(business_id: str, owner: str) -> Row:
    """The reminder job at each hour around the end of a case's own trial with a membership."""
    namespace = _run_namespace(business_id)
    notifier = Notifier(get_email_sender(), get_sms_sender(), get_push_sender())
    params = {"business": business_id, "owner": owner}
    async with SessionLocal() as db:
        business = await db.get(Business, business_id)
        if business is None or await db.scalar(text(_OWNED), params) is None:
            raise RuntimeError("the business is not a fresh trial this case signed up")
        tz = zone(business.timezone)
        last = clock.now().astimezone(tz).date() + timedelta(days=1)
        business.trial_ends_at = datetime.combine(last, time(14, 30), tz)
        client = Client(id=new_id("client"), business_id=business_id, name="Maren Holt")
        item = Item(
            id=new_id("item"),
            business_id=business_id,
            kind="subscription",
            name="Monthly care",
            price_cents=4000,
            interval=1,
            frequency="month",
        )
        db.add_all([client, item])
        await db.flush()
        db.add(
            Subscription(
                id=new_id("subscription"),
                business_id=business_id,
                client_id=client.id,
                item_id=item.id,
                status="active",
            )
        )
        await db.commit()
    recorded: list[int] = []
    hours = [(-3, 8), (-3, 9), (-2, 9), (0, 8), (0, 9), (0, 9), (0, 10), (1, 9), (2, 9)]
    for day, hour in hours:
        async with SessionLocal() as db:
            _confine(db, namespace, with_loader_criteria(Business, Business.id == business_id))
            at = datetime.combine(last + timedelta(days=day), time(hour, 5), tz)
            await run_trial_reminders(db, notifier, at)
            notices = await db.scalar(text(_PLAN_NOTICES), {"business": business_id})
            recorded.append(int(notices or 0))
    return {"ends_on": last.isoformat(), "recorded": recorded}


async def trial_reminders_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions trial-reminders")
    parser.add_argument("business_id")
    parser.add_argument("owner_email")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await trial_reminders(args.business_id, args.owner_email)))
    finally:
        await engine.dispose()


async def intake(form_id: str, client_id: str) -> Row:
    """The intake-form job as the run's worker runs it, narrowed to a case's own form and client."""
    namespace = _run_namespace(form_id, client_id)
    notifier = Notifier(get_email_sender(), get_sms_sender(), get_push_sender())
    async with SessionLocal() as db:
        _confine(
            db,
            namespace,
            with_loader_criteria(Form, Form.id == form_id),
            with_loader_criteria(Booking, Booking.client_id == client_id),
        )
        return {"issued": await run_intake_forms(db, notifier, clock.now())}


async def intake_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions intake")
    parser.add_argument("form_id")
    parser.add_argument("client_id")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await intake(args.form_id, args.client_id)))
    finally:
        await engine.dispose()


async def invite_age(seconds: int, ids: list[str]) -> Row:
    namespace = _run_namespace(*ids)
    async with SessionLocal() as db:
        _confine(db, namespace, with_loader_criteria(Staff, Staff.id.in_(ids)))
        invites = list((await db.execute(select(Staff).with_for_update())).scalars())
        if len(invites) != len(ids) or any(
            row.status != "invited" or not _fresh(row.created_at) for row in invites
        ):
            raise RuntimeError("only open invites this case sent")
        invited_at = clock.now() - timedelta(seconds=seconds)
        for row in invites:
            row.invited_at = invited_at
        await db.commit()
    return {"invited_at": invited_at.isoformat()}


async def invite_age_main(argv: list[str]) -> None:
    """Date invites a case sent `seconds` back, so their links lapse as a week-old one would."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions invite-age")
    parser.add_argument("seconds", type=int)
    parser.add_argument("ids", nargs="+")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await invite_age(args.seconds, list(args.ids))))
    finally:
        await engine.dispose()


async def texting_number(business_id: str) -> Row:
    """Give a business this case opened its own texting number, as the seed gives Birch & Bark."""
    namespace = _run_namespace(business_id)
    for _ in range(5):
        # the seed's numbers end in 19x inside the namespace, so a lower line never takes one
        number = f"+1{secrets.choice(range(200, 1000))}{namespace}{secrets.randbelow(190):03d}"
        async with SessionLocal() as db:
            _confine(db, namespace, with_loader_criteria(Business, Business.id == business_id))
            business = await db.scalar(select(Business).with_for_update())
            if (
                business is None
                or business.sms_number is not None
                or not _fresh(business.created_at)
            ):
                raise RuntimeError("only a business this case opened, before it has a number")
            business.sms_number = number
            try:
                await db.commit()
            except IntegrityError:
                continue
        return {"number": number}
    raise RuntimeError("every number tried belongs to another business")


async def texting_number_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions texting-number")
    parser.add_argument("business_id")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await texting_number(args.business_id)))
    finally:
        await engine.dispose()


async def broadcast_job(broadcast_id: str, at: datetime) -> Row:
    namespace = _run_namespace(broadcast_id)
    async with SessionLocal() as db:
        _confine(db, namespace, with_loader_criteria(Broadcast, Broadcast.id == broadcast_id))
        owned = await db.scalar(select(Broadcast))
        if (
            owned is None
            or owned.status not in ("scheduled", "sending")
            or not _fresh(owned.created_at)
        ):
            raise RuntimeError("only a broadcast this case queued and that is still due")
        await db.commit()
        # the tier's own worker resumes any sending broadcast, so it may finish a fan-out this began
        for _ in range(60):
            await run_due_broadcasts(
                db, get_sms_sender(), get_email_sender(), get_push_sender(), at
            )
            status = await db.scalar(select(Broadcast.status).where(Broadcast.id == broadcast_id))
            await db.commit()
            if status != "sending":
                break
            await asyncio.sleep(1)
    return await broadcasts([broadcast_id])


async def broadcast_job_main(argv: list[str]) -> None:
    """Run the broadcast job at `at` for one broadcast a case queued until it stops sending."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions broadcast-job")
    parser.add_argument("broadcast_id")
    parser.add_argument("at", type=datetime.fromisoformat)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await broadcast_job(args.broadcast_id, args.at)))
    finally:
        await engine.dispose()


async def tax_quarter(business_id: str) -> Row:
    """Bill a GST and PST sale into the business's last quarter, so it has a return to file."""
    async with SessionLocal() as db:
        business = await db.get(Business, business_id)
        client = await db.scalar(select(Client.id).where(Client.business_id == business_id))
        if business is None or client is None:
            raise SystemExit(f"{business_id} needs a client before it can bill a quarter")
        tz = zone(business.timezone)
        current, _ = period_of(clock.today(tz), "quarterly")
        start, end = period_of(add_months(current, -1), "quarterly")
        tax = {"GST": 500, "PST": 700}
        last = await db.scalar(
            select(func.max(Invoice.number)).where(Invoice.business_id == business_id)
        )
        invoice = Invoice(
            id=new_id("invoice"),
            business_id=business_id,
            client_id=client,
            number=(last or 0) + 1,
            status="sent",
            currency="CAD",
            subtotal_cents=10000,
            tax_total_cents=1200,
            total_cents=11200,
            issued_at=datetime.combine(start + timedelta(days=20), time(12), tzinfo=tz),
        )
        db.add(invoice)
        await db.flush()
        await ledger.post_invoice(db, invoice, TaxResult(10000, 1200, 11200, tax, []))
        await db.commit()
    await engine.dispose()
    return {"start": start.isoformat(), "end": end.isoformat()}


def tax_quarter_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions tax-quarter")
    parser.add_argument("business_id")
    args = parser.parse_args(argv)
    print(json.dumps(asyncio.run(tax_quarter(args.business_id))))


# no money or saved cards, so a merge is not blocked; no demo name list has it, so it is unique
DUPLICATE = "Robin Ashgrove"


_MICROS_PER_CENT = 10_000


async def spend(business_id: str, cents: int) -> Row:
    """Set a run business's model spend this month, as its calls would have added it up."""
    namespace = _run_namespace(business_id)
    async with SessionLocal() as db:
        _confine(db, namespace)
        business = await db.get(Business, business_id)
        if business is None:
            raise RuntimeError("only a business in the run's namespace")
        timezone = business.timezone
    store = RedisSpendStore()
    month = spend_month(clock.now(), timezone)
    spent = await store.spent(business_id, month)
    micros = await store.add(business_id, month, cents * _MICROS_PER_CENT - spent)
    return {"business": business_id, "month": month, "micros": micros}


async def spend_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions spend")
    parser.add_argument("business_id")
    parser.add_argument("cents", type=int)
    args = parser.parse_args(argv)
    if args.cents < 0:
        parser.error("cents can't be negative")
    try:
        print(json.dumps(await spend(args.business_id, args.cents)))
    finally:
        await engine.dispose()


async def check_in(booking_id: str) -> Row:
    """Check a run's visit in as its business's owner would, through the bookings service."""
    namespace = _run_namespace(booking_id)
    async with SessionLocal() as db:
        _confine(db, namespace)
        booking = await db.get(Booking, booking_id)
        if booking is None:
            raise RuntimeError("only a booking in the run's namespace")
        owner = await db.scalar(
            select(Staff).where(
                Staff.business_id == booking.business_id,
                Staff.role == "owner",
                Staff.status == "active",
                Staff.user_id.is_not(None),
            )
        )
        if owner is None or owner.user_id is None:
            raise RuntimeError("the booking's business has no active owner")
        principal = Principal(
            user_id=owner.user_id,
            business_id=booking.business_id,
            staff_id=owner.id,
            role=owner.role,
        )
        checked = await BookingService(db, principal, get_payment_gateway()).check_in(booking_id)
        return {"booking": checked.id, "checked_in_at": str(checked.checked_in_at)}


async def check_in_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions check-in")
    parser.add_argument("booking_id")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await check_in(args.booking_id)))
    finally:
        await engine.dispose()


async def playbooks(business_id: str, subject_id: str | None) -> Row:
    """Run a run business's playbooks now, as the worker's 15-minute schedule would."""
    namespace = _run_namespace(business_id, *([subject_id] if subject_id else []))
    async with SessionLocal() as db:
        _confine(db, namespace)
        made = await run_playbooks(
            db,
            get_language_model(),
            get_spend_store(),
            get_locks(),
            clock.now(),
            business_id=business_id,
            subject_id=subject_id,
        )
    return {"business": business_id, "proposals": made}


async def forget_proposals(business_id: str, keep: list[str]) -> Row:
    """Delete a run business's playbook proposals except the case's own."""
    namespace = _run_namespace(business_id)
    async with SessionLocal() as db:
        _confine(db, namespace)
        rows = await db.scalars(
            scoped_delete(Proposal, business_id)
            .where(Proposal.conversation_id.is_(None), Proposal.id.not_in(keep))
            .returning(Proposal.id)
        )
        deleted = list(rows.all())
        await db.commit()
    return {"business": business_id, "deleted": deleted}


async def forget_proposals_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions forget-proposals")
    parser.add_argument("business_id")
    parser.add_argument("--keep", action="append", default=[], help="a proposal the case made")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await forget_proposals(args.business_id, args.keep)))
    finally:
        await engine.dispose()


async def playbooks_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions playbooks")
    parser.add_argument("business_id")
    parser.add_argument("--subject", help="only this thread, invoice or payment")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await playbooks(args.business_id, args.subject)))
    finally:
        await engine.dispose()


async def invoice_overdue(invoice_id: str, days: int) -> Row:
    """Make a case's sent invoice `days` late, its automatic overdue notice sent that day."""
    namespace = _run_namespace(invoice_id)
    late = clock.now() - timedelta(days=days)
    async with SessionLocal() as db:
        _confine(db, namespace, with_loader_criteria(Invoice, Invoice.id == invoice_id))
        invoice = await db.scalar(select(Invoice).with_for_update())
        if invoice is None or not _fresh(invoice.created_at) or invoice.overdue_notified_at:
            raise RuntimeError("only a sent invoice this case made, before its overdue notice")
        invoice.due_at = late
        business_id = invoice.business_id
        await db.commit()
    async with SessionLocal() as db:
        swept = await sweep_overdue(db, business_id, clock.now(), invoice_id=invoice_id)
        await send_queued(db, get_email_sender(), get_sms_sender(), get_push_sender())
        await db.execute(
            update(Invoice).where(Invoice.id == invoice_id).values(overdue_notified_at=late)
        )
        await db.commit()
    return {"invoice": invoice_id, "swept": swept, "notified_at": late.isoformat()}


async def invoice_overdue_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions invoice-overdue")
    parser.add_argument("invoice_id")
    parser.add_argument("days", type=int, help="days late, and days since the notice")
    args = parser.parse_args(argv)
    if args.days < 0:
        parser.error("days can't be negative")
    try:
        print(json.dumps(await invoice_overdue(args.invoice_id, args.days)))
    finally:
        await engine.dispose()


# open playbook work the apps list on Today: not snoozed, and its subject unchanged since
_ON_TODAY = """
SELECT count(*) AS n FROM proposals p
WHERE p.business_id = :business AND p.status = 'open' AND p.conversation_id IS NULL
  AND (p.snoozed_until IS NULL OR p.snoozed_until <= now())
  AND NOT EXISTS (
      SELECT 1 FROM messages m WHERE p.subject_type = 'thread' AND m.thread_id = p.subject_id
      AND m.created_at > p.created_at)
  AND NOT EXISTS (
      SELECT 1 FROM invoices i WHERE p.subject_type = 'invoice' AND i.id = p.subject_id
      AND i.updated_at > p.created_at)
"""


def _decoded(rows: list[Row], *columns: str) -> list[Row]:
    return [
        {key: json.loads(v) if key in columns and isinstance(v, str) else v for key, v in r.items()}
        for r in rows
    ]


async def assistant_state(business_id: str) -> Row:
    """The assistant's work in a case's business, read as another device would."""
    _run_namespace(business_id)
    params: dict[str, object] = {"business": business_id}
    [business] = await _rows(
        "SELECT id, assistant_enabled, sms_number FROM businesses WHERE id = :business", params
    )
    [today] = await _rows(_ON_TODAY, params)
    proposals = await _rows(
        "SELECT p.id, p.status, p.subject_type, p.subject_id, p.conversation_id, p.decided_by, "
        "p.snoozed_until, p.steps::text AS steps, "
        "COALESCE(t.client_id, i.client_id) AS client_id FROM proposals p "
        "LEFT JOIN threads t ON p.subject_type = 'thread' AND t.id = p.subject_id "
        "LEFT JOIN invoices i ON p.subject_type = 'invoice' AND i.id = p.subject_id "
        "WHERE p.business_id = :business ORDER BY p.created_at, p.id",
        params,
    )
    conversations = await _rows(
        "SELECT id, user_id, turns->-1->>'status' AS status, turns->0->>'text' AS question "
        "FROM conversations WHERE business_id = :business ORDER BY created_at, id",
        params,
    )
    return {
        "business": business,
        "today": today["n"],
        "proposals": _decoded(proposals, "steps"),
        "threads": await _rows(
            "SELECT id, client_id FROM threads WHERE business_id = :business ORDER BY id", params
        ),
        "messages": await _rows(
            "SELECT t.client_id, m.direction, m.body, m.status FROM messages m "
            "JOIN threads t ON t.id = m.thread_id WHERE m.business_id = :business "
            "ORDER BY m.created_at, m.id",
            params,
        ),
        "reminders": await _rows(
            "SELECT entity_id FROM audits WHERE business_id = :business "
            "AND action = 'invoice.remind' ORDER BY created_at, id",
            params,
        ),
        "memories": await _rows(
            "SELECT id, parent_type, parent_id, body FROM notes WHERE business_id = :business "
            "AND parent_type IN ('business', 'user') ORDER BY created_at, id",
            params,
        ),
        "conversations": conversations,
        "bookings": await _rows(
            "SELECT id, client_id, staff_id, starts_at, status, checked_in_at FROM bookings "
            "WHERE business_id = :business AND deleted_at IS NULL ORDER BY starts_at, id",
            params,
        ),
        "addons": await _rows(
            "SELECT booking_id, item_id, quantity FROM addons WHERE business_id = :business "
            "ORDER BY created_at, id",
            params,
        ),
        "visit_notes": await _rows(
            "SELECT parent_id, body FROM notes WHERE business_id = :business "
            "AND parent_type = 'booking' ORDER BY created_at, id",
            params,
        ),
    }


async def assistant_main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(prog="python -m e2e.actions assistant")
    parser.add_argument("business_id")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(await assistant_state(args.business_id)))
    finally:
        await engine.dispose()


def model_fault_main(argv: list[str]) -> None:
    """Queue a model stand-in fault for the calls whose request holds the case's token."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions model-fault")
    parser.add_argument("token")
    parser.add_argument("fault", choices=FAULTS)
    parser.add_argument("--count", type=int, default=1)
    parser.add_argument("--tool", default="")
    parser.add_argument("--arguments", default="{}", help="the call's arguments as JSON")
    parser.add_argument("--seconds", type=float, default=0)
    args = parser.parse_args(argv)
    arguments = json.loads(args.arguments)
    if not isinstance(arguments, dict):
        parser.error("--arguments must be a JSON object")
    fail_next(
        Path(os.environ["E2E_MODEL_FAULTS"]),
        args.token,
        args.fault,
        count=args.count,
        tool=args.tool,
        arguments=arguments,
        seconds=args.seconds,
    )


async def _has_series(db: AsyncSession, biz: str) -> bool:
    found = await db.execute(
        select(Recurrence.id)
        .join(Slot, Slot.recurrence_id == Recurrence.id)
        .where(
            Recurrence.business_id == biz,
            Recurrence.client_id.is_not(None),
            Recurrence.status == "active",
            Slot.starts_at > clock.now(),
        )
        .limit(1)
    )
    return found.first() is not None


async def _has_low_stock(db: AsyncSession, biz: str) -> bool:
    found = await db.execute(
        select(Item.id)
        .where(
            Item.business_id == biz,
            Item.track_stock.is_(True),
            Item.active.is_(True),
            Item.stock_on_hand <= Item.low_stock_at,
        )
        .limit(1)
    )
    return found.first() is not None


async def _has_duplicate(db: AsyncSession, biz: str) -> bool:
    found = await db.execute(
        select(Client.id)
        .where(
            Client.business_id == biz,
            Client.name == DUPLICATE,
            Client.deleted_at.is_(None),
        )
        .limit(1)
    )
    return found.first() is not None


async def _has_dispute(db: AsyncSession, biz: str) -> bool:
    found = await db.execute(
        select(Payment.id)
        .where(Payment.business_id == biz, Payment.dispute_status.is_not(None))
        .limit(1)
    )
    return found.first() is not None


async def _series_body(db: AsyncSession, biz: str) -> dict[str, object]:
    active = (Client.business_id == biz, Client.status == "active", Client.deleted_at.is_(None))
    subject = (
        await db.execute(
            select(Subject)
            .join(Client, Client.id == Subject.client_id)
            .where(*active)
            .order_by(Subject.id)
            .limit(1)
        )
    ).scalar_one_or_none()
    client_id = (
        subject.client_id
        if subject is not None
        else (
            await db.execute(select(Client.id).where(*active).order_by(Client.id).limit(1))
        ).scalar_one()
    )
    service = (
        await db.execute(
            select(Item)
            .where(
                Item.business_id == biz,
                Item.kind == "service",
                Item.active.is_(True),
                Item.duration_min > 0,
            )
            .order_by(Item.duration_min, Item.id)
            .limit(1)
        )
    ).scalar_one()
    owner = (
        await db.execute(select(Staff).where(Staff.business_id == biz, Staff.role == "owner"))
    ).scalar_one()
    business = await db.get(Business, biz)
    assert business is not None
    tz = ZoneInfo(business.timezone)
    today = clock.today(tz)
    wednesday = today + timedelta(days=(2 - today.weekday()) % 7 + 7)
    starts_at = datetime.combine(wednesday, datetime.min.time(), tz).replace(hour=15)
    return {
        "client_id": client_id,
        "subject_id": subject.id if subject is not None else None,
        "item_id": service.id,
        "staff_id": owner.id,
        "starts_at": starts_at.isoformat(),
        "frequency": "week",
        "interval": 2,
        "byday": ["WE"],
        "count": 6,
        "confirmation": "none",
    }


async def _dispute_event(db: AsyncSession, biz: str) -> bytes:
    refunded = select(Payment.parent_payment_id).where(Payment.parent_payment_id.is_not(None))
    payment = (
        await db.execute(
            select(Payment)
            .where(
                Payment.business_id == biz,
                Payment.kind == "payment",
                Payment.method == "card",
                Payment.status == "succeeded",
                Payment.provider_ref.like("pi_%"),
                Payment.id.not_in(refunded),
            )
            .order_by(Payment.paid_at.desc(), Payment.id)
            .limit(1)
        )
    ).scalar_one()
    due_by = int(clock.now().timestamp()) + 7 * 86400
    event = {
        "id": f"evt_web_{payment.id}",
        "object": "event",
        "type": "charge.dispute.created",
        "data": {
            "object": {
                "id": f"dp_web_{payment.id}",
                "object": "dispute",
                "payment_intent": payment.provider_ref,
                "amount": payment.amount_cents,
                "currency": payment.currency.lower(),
                "status": "needs_response",
                "reason": "product_not_received",
                "evidence_details": {"due_by": due_by},
                "balance_transactions": [{"fee": 1500}],
            }
        },
    }
    return json.dumps(event).encode()


def _stripe_signature(payload: bytes) -> str:
    stamp = str(int(clock.wall().timestamp()))
    secret = get_settings().stripe_webhook_secret.encode()
    digest = hmac.new(secret, f"{stamp}.".encode() + payload, hashlib.sha256).hexdigest()
    return f"t={stamp},v1={digest}"


async def sign_in(http: httpx.AsyncClient, *, email: str, password: str) -> str:
    """A native password login against the auth service, as the mobile app does it."""
    auth = get_settings().auth_public_url
    flow = await http.get(f"{auth}/self-service/login/api")
    flow.raise_for_status()
    login = await http.post(
        f"{auth}/self-service/login",
        params={"flow": flow.json()["id"]},
        json={"method": "password", "identifier": email, "password": password},
    )
    login.raise_for_status()
    return str(login.json()["session_token"])


async def web_fixtures(seeded: str) -> None:
    biz = run_id(seeded)
    async with SessionLocal() as db:
        need_series = not await _has_series(db, biz)
        need_stock = not await _has_low_stock(db, biz)
        need_dispute = not await _has_dispute(db, biz)
        need_duplicate = not await _has_duplicate(db, biz)
        series = await _series_body(db, biz) if need_series else None
        dispute = await _dispute_event(db, biz) if need_dispute else None
    await engine.dispose()

    added: list[str] = []
    async with httpx.AsyncClient(base_url=os.environ["API_URL"], timeout=30) as http:
        owner = run_email(demo_business(seeded).owner_login)
        http.headers["X-Session-Token"] = await sign_in(http, email=owner, password=DEMO_PASSWORD)
        http.headers["X-Business-Id"] = biz
        stamp = clock.today(UTC).isoformat()
        if series is not None:
            booked = await http.post(
                "/v1/recurrences",
                json=series,
                headers={"Idempotency-Key": f"web-fixtures-series-{stamp}"},
            )
            booked.raise_for_status()
            added.append("a client series")
        if need_stock:
            made = await http.post(
                "/v1/items",
                json={
                    "kind": "product",
                    "name": "Ear Cleaning Wipes",
                    "price_cents": 1600,
                    "cost_cents": 700,
                    "category": "Retail",
                    "track_stock": True,
                    "low_stock_at": 5,
                },
                headers={"Idempotency-Key": f"web-fixtures-item-{stamp}"},
            )
            made.raise_for_status()
            restocked = await http.post(
                f"/v1/items/{made.json()['id']}/restock",
                json={"quantity": 2, "note": "Opening count"},
                headers={"Idempotency-Key": f"web-fixtures-restock-{stamp}"},
            )
            restocked.raise_for_status()
            added.append("a low-stock product")
        if need_duplicate:
            client = await http.post(
                "/v1/clients",
                json={"name": DUPLICATE},
                headers={"Idempotency-Key": f"web-fixtures-duplicate-{stamp}"},
            )
            client.raise_for_status()
            added.append("a duplicate client")
        if dispute is not None:
            hook = await http.post(
                "/webhooks/stripe",
                content=dispute,
                headers={
                    "Content-Type": "application/json",
                    "Stripe-Signature": _stripe_signature(dispute),
                },
            )
            hook.raise_for_status()
            added.append("a dispute")
    print(f"web fixtures: added {', '.join(added)}" if added else "web fixtures: all present")


def web_fixtures_main(argv: list[str]) -> None:
    """Give the web smoke test a series, low stock, a dispute and a duplicate client."""
    parser = argparse.ArgumentParser(prog="python -m e2e.actions web-fixtures")
    parser.add_argument("--business", default=FIXTURE_BUSINESS, choices=DEMO_IDS)
    asyncio.run(web_fixtures(parser.parse_args(argv).business))


COMMANDS: dict[str, Callable[[list[str]], None]] = {
    "plan": lambda argv: asyncio.run(plan_main(argv)),
    "trial-clock": lambda argv: asyncio.run(trial_clock_main(argv)),
    "trial-reminders": lambda argv: asyncio.run(trial_reminders_main(argv)),
    "native-push": native_push_main,
    "order-alert": order_alert_main,
    "payment-account": payment_account_main,
    "billing": billing_main,
    "card-paid": card_paid_main,
    "entitlement": entitlement_main,
    "outreach": lambda argv: asyncio.run(outreach_main(argv)),
    "files": lambda argv: asyncio.run(files_main(argv)),
    "notes": notes_main,
    "client-photo": client_photo_main,
    "web-fixtures": web_fixtures_main,
    "tax-quarter": tax_quarter_main,
    "text-in": text_in_main,
    "expiry": lambda argv: asyncio.run(expiry_main(argv)),
    "invite-age": lambda argv: asyncio.run(invite_age_main(argv)),
    "intake": lambda argv: asyncio.run(intake_main(argv)),
    "texting-number": lambda argv: asyncio.run(texting_number_main(argv)),
    "broadcast-job": lambda argv: asyncio.run(broadcast_job_main(argv)),
    "spend": lambda argv: asyncio.run(spend_main(argv)),
    "check-in": lambda argv: asyncio.run(check_in_main(argv)),
    "model-fault": model_fault_main,
    "playbooks": lambda argv: asyncio.run(playbooks_main(argv)),
    "forget-proposals": lambda argv: asyncio.run(forget_proposals_main(argv)),
    "invoice-overdue": lambda argv: asyncio.run(invoice_overdue_main(argv)),
    "assistant": lambda argv: asyncio.run(assistant_main(argv)),
}


def main() -> None:
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        raise SystemExit(f"usage: python -m e2e.actions {{{','.join(COMMANDS)}}} ...")
    COMMANDS[sys.argv[1]](sys.argv[2:])


if __name__ == "__main__":
    main()
