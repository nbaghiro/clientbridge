"""Partial and multiple refunds: credit notes on the ledger, guarded against over-refunding."""

import json

import httpx
import pytest
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.ids import new_id
from clientbridge.models.billing import Invoice, Order
from clientbridge.models.business import Business, User
from clientbridge.models.catalog import GiftCard, Package
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Device
from clientbridge.models.scheduling import Booking
from clientbridge.services import ledger
from clientbridge.services.payments import next_credit_note
from clientbridge.services.tax import TaxResult
from tests.conftest import (
    BIZ,
    OWNER_USER,
    Factory,
    FakeEmailSender,
    FakePaymentGateway,
    FakePushSender,
    FakeSmsSender,
)
from tests.helpers import (
    booking_off_the_ledger,
    card_pay,
    client_id,
    column,
    enable_payments,
    ok,
    payment_by_ref,
    sent_invoice,
    stripe_event,
)
from tests.helpers import key as retry_key

GOOD = {"Stripe-Signature": "good"}


def _settled(event_id: str, pi: str) -> str:
    return json.dumps(
        {"id": event_id, "type": "payment_intent.succeeded", "data": {"object": {"id": pi}}}
    )


async def _paid_invoice(api: httpx.AsyncClient, db: AsyncSession) -> tuple[str, str]:
    """A sent $100 + $12 tax invoice, paid in full by card and settled."""
    await enable_payments(db)
    inv = Invoice(
        id=new_id("invoice"),
        business_id=BIZ,
        client_id=await client_id(db),
        number=9700,
        status="sent",
        currency="CAD",
        subtotal_cents=10000,
        tax_total_cents=1200,
        total_cents=11200,
        issued_at=clock.now(),
    )
    db.add(inv)
    await db.flush()
    await ledger.post_invoice(db, inv, TaxResult(10000, 1200, 11200, {"GST": 1200}, []))
    pay_id = await card_pay(api, db, inv.id)
    pi = (await db.execute(select(Payment.provider_ref).where(Payment.id == pay_id))).scalar_one()
    assert pi is not None
    res = await api.post("/webhooks/stripe", content=_settled(f"evt_{inv.id}", pi), headers=GOOD)
    assert res.status_code == 200
    return inv.id, pay_id


async def _invoice_net(db: AsyncSession, inv_id: str, kind: str) -> int:
    return await ledger.subject_balance(
        db, BIZ, category=kind, subject_type="invoice", subject_id=inv_id
    )


async def _status(db: AsyncSession, inv_id: str) -> str:
    return (
        await db.execute(select(ledger.invoice_status_expr()).where(Invoice.id == inv_id))
    ).scalar_one()


async def _refunds(db: AsyncSession, payment_id: str) -> int:
    return (
        await db.execute(
            select(func.count())
            .select_from(Payment)
            .where(Payment.parent_payment_id == payment_id, Payment.kind == "refund")
        )
    ).scalar_one()


async def test_partial_refunds_unwind_revenue_and_tax_pro_rata(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)

    first = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 2800}, headers=retry_key()
    )
    assert first.status_code == 200, first.text
    assert await _status(db, inv_id) == "paid"  # a partial credit note leaves it settled
    assert await ledger.collected(db, BIZ, "invoice", inv_id) == (8400, True)
    assert await _invoice_net(db, inv_id, "revenue") == -7500
    assert await _invoice_net(db, inv_id, "tax") == -900

    second = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 5600}, headers=retry_key()
    )
    assert second.status_code == 200, second.text
    assert await _invoice_net(db, inv_id, "revenue") == -2500
    assert await _invoice_net(db, inv_id, "tax") == -300

    rest = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key()
    )  # no amount = what's left
    assert rest.status_code == 200, rest.text
    assert await _status(db, inv_id) == "refunded"
    assert await ledger.collected(db, BIZ, "invoice", inv_id) == (0, True)
    assert await _invoice_net(db, inv_id, "revenue") == 0
    assert await _invoice_net(db, inv_id, "tax") == 0
    assert await _refunds(db, pay_id) == 3


async def test_a_refunded_invoice_is_not_sent_again(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    refund = await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    assert refund.status_code == 200, refund.text
    assert await _status(db, inv_id) == "refunded"
    assert (await as_owner.get(f"/v1/previews/invoices/{inv_id}/send")).status_code == 409
    sent = await as_owner.post(f"/v1/invoices/{inv_id}/send", headers=retry_key())
    assert sent.status_code == 409, sent.text


async def test_uneven_partial_refunds_clear_every_cent_of_tax(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    for amount in (3701, 3700):
        res = await as_owner.post(
            f"/v1/payments/{pay_id}/refund", json={"amount_cents": amount}, headers=retry_key()
        )
        assert res.status_code == 200, res.text
    assert await _invoice_net(db, inv_id, "tax") == -(1200 - 792)
    assert (
        await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    ).status_code == 200
    assert await _invoice_net(db, inv_id, "tax") == 0
    assert await _invoice_net(db, inv_id, "revenue") == 0


async def test_over_refund_and_bad_amounts_409(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    for amount in (11201, 0, -5):
        res = await as_owner.post(
            f"/v1/payments/{pay_id}/refund", json={"amount_cents": amount}, headers=retry_key()
        )
        assert res.status_code == 409, amount
    assert (
        await as_owner.post(
            f"/v1/payments/{pay_id}/refund", json={"amount_cents": 11000}, headers=retry_key()
        )
    ).is_success
    assert (
        await as_owner.post(
            f"/v1/payments/{pay_id}/refund", json={"amount_cents": 300}, headers=retry_key()
        )
    ).status_code == 409  # only 200 left
    assert (
        await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    ).is_success
    again = await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    assert again.status_code == 409  # fully refunded
    assert await _refunds(db, pay_id) == 2


async def test_a_refused_refund_names_the_code_its_preview_shows(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    ok(await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key()))
    preview = ok(await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")).json()
    again = await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    assert preview["blocked"] == again.json()["error"] == "already_refunded"
    assert again.status_code == 409
    failed = await _entitlement_payment(db, 5000)
    failed.status = "failed"
    await db.flush()
    preview = ok(await as_owner.get(f"/v1/payments/{failed.id}/refund-preview")).json()
    refused = await as_owner.post(f"/v1/payments/{failed.id}/refund", json={}, headers=retry_key())
    assert preview["blocked"] == refused.json()["error"] == "not_succeeded"
    assert refused.status_code == 409 and preview["whole_only"] is False


async def test_refund_replay_does_not_refund_twice(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    headers = {"Idempotency-Key": "refund-once"}
    url = f"/v1/payments/{pay_id}/refund"
    first = await as_owner.post(url, json={"amount_cents": 1000}, headers=headers)
    retry = await as_owner.post(url, json={"amount_cents": 1000}, headers=headers)
    assert first.status_code == retry.status_code == 200
    assert retry.json()["refund_id"] == first.json()["refund_id"]
    assert await _refunds(db, pay_id) == 1


async def test_staff_cannot_refund_403(as_staff: httpx.AsyncClient, db: AsyncSession) -> None:
    await enable_payments(db)
    payment = await _entitlement_payment(db, 5000)
    res = await as_staff.post(
        f"/v1/payments/{payment.id}/refund", json={"amount_cents": 100}, headers=retry_key()
    )
    assert res.status_code == 403
    assert await _refunds(db, payment.id) == 0


async def test_other_business_payment_404(
    as_owner: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    await enable_payments(db)
    other = await factory.business()
    client = await factory.client(business=other)
    foreign = Payment(
        id=new_id("payment"),
        business_id=other.id,
        client_id=client.id,
        kind="payment",
        amount_cents=5000,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref="pi_foreign_refund",
        status="succeeded",
    )
    db.add(foreign)
    await db.flush()
    res = await as_owner.post(
        f"/v1/payments/{foreign.id}/refund", json={"amount_cents": 100}, headers=retry_key()
    )
    assert res.status_code == 404


async def test_order_stays_paid_until_fully_refunded(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    line = {"description": "Latte", "quantity": 2, "unit_amount_cents": 500}
    order = (await as_owner.post("/v1/orders", json={"lines": [line]})).json()
    checkout = (await as_owner.post(f"/v1/orders/{order['id']}/checkout")).json()
    pi = (
        await db.execute(select(Payment.provider_ref).where(Payment.id == checkout["payment_id"]))
    ).scalar_one()
    assert pi is not None
    await as_owner.post("/webhooks/stripe", content=_settled("evt_ord_ref", pi), headers=GOOD)
    total = order["total_cents"]

    part = await as_owner.post(
        f"/v1/payments/{checkout['payment_id']}/refund",
        json={"amount_cents": 300},
        headers=retry_key(),
    )
    assert part.status_code == 200, part.text
    status = (
        await db.execute(select(ledger.order_status_expr()).where(Order.id == order["id"]))
    ).scalar_one()
    assert status == "paid"
    assert await ledger.collected(db, BIZ, "order", order["id"]) == (total - 300, True)

    assert (
        await as_owner.post(
            f"/v1/payments/{checkout['payment_id']}/refund", json={}, headers=retry_key()
        )
    ).is_success
    status = (
        await db.execute(select(ledger.order_status_expr()).where(Order.id == order["id"]))
    ).scalar_one()
    assert status == "refunded"
    assert await ledger.collected(db, BIZ, "order", order["id"]) == (0, True)


async def _entitlement_payment(db: AsyncSession, amount: int) -> Payment:
    payment = Payment(
        id=new_id("payment"),
        business_id=BIZ,
        client_id=await client_id(db),
        kind="payment",
        amount_cents=amount,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref=f"pi_{new_id('payment')[4:16]}",
        status="succeeded",
        paid_at=clock.now(),
    )
    db.add(payment)
    await db.flush()
    return payment


async def test_gift_card_purchase_refunds_in_full_only(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    payment = await _entitlement_payment(db, 5000)
    card = GiftCard(
        id=new_id("gift_card"),
        business_id=BIZ,
        code="REFUND-GC-01",
        initial_cents=5000,
        status="active",
        payment_id=payment.id,
    )
    db.add(card)
    await db.flush()
    await ledger.post_payment(db, payment)
    await db.commit()  # the 409 below rolls the request back; keep the setup
    pay_id, card_id = payment.id, card.id

    part = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert part.status_code == 409
    assert part.json()["error"] == "whole_only"
    full = await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    assert full.status_code == 200, full.text
    card = (await db.execute(select(GiftCard).where(GiftCard.id == card_id))).scalar_one()
    assert await ledger.gift_card_balance(db, card) == 0
    status = (await db.execute(select(GiftCard.status).where(GiftCard.id == card_id))).scalar_one()
    assert status == "void"


async def test_package_purchase_refunds_in_full_only(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    payment = await _entitlement_payment(db, 5600)
    package = Package(
        id=new_id("package"),
        business_id=BIZ,
        client_id=payment.client_id,
        item_id="it_pkg5",
        sessions_total=5,
        status="active",
        payment_id=payment.id,
    )
    db.add(package)
    await db.flush()
    await ledger.post_payment(db, payment)
    await db.commit()  # the 409 below rolls the request back; keep the setup
    pay_id, package_id = payment.id, package.id

    part = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert part.status_code == 409
    assert part.json()["error"] == "whole_only"
    assert (
        await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    ).status_code == 200
    deferred = await ledger.balance(
        db, BIZ, owner_type="package", owner_id=package_id, category="deferred"
    )
    assert deferred == 0


async def test_forfeited_deposit_refunds_in_full_only(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    booking_id = (
        (await db.execute(select(Booking.id).where(Booking.business_id == BIZ).limit(1)))
        .scalars()
        .first()
    )
    assert booking_id
    await db.execute(
        update(Booking).where(Booking.id == booking_id).values(deposit_status="forfeited")
    )
    deposit = Payment(
        id=new_id("payment"),
        business_id=BIZ,
        client_id=await client_id(db),
        kind="deposit",
        booking_id=booking_id,
        amount_cents=2000,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref="pi_forfeited_dep",
        status="succeeded",
    )
    db.add(deposit)
    await db.flush()
    res = await as_owner.post(
        f"/v1/payments/{deposit.id}/refund", json={"amount_cents": 500}, headers=retry_key()
    )
    assert res.status_code == 409
    assert res.json()["error"] == "whole_only"


def _refund_event(
    event_id: str, pi: str, refund_id: str, amount: int, *, status: str = "succeeded"
) -> str:
    return json.dumps(
        {
            "id": event_id,
            "type": "refund.created",
            "data": {
                "object": {
                    "id": refund_id,
                    "object": "refund",
                    "payment_intent": pi,
                    "amount": amount,
                    "status": status,
                }
            },
        }
    )


async def test_stripe_side_refunds_record_each_object_once(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _entitlement_payment(db, 5000)
    pi = str(payment.provider_ref)
    for event_id, refund_id, amount in [("evt_a", "re_a", 2000), ("evt_b", "re_b", 1000)]:
        body = _refund_event(event_id, pi, refund_id, amount)
        assert (await api.post("/webhooks/stripe", content=body, headers=GOOD)).status_code == 200
    assert await _refunds(db, payment.id) == 2
    await api.post(
        "/webhooks/stripe", content=_refund_event("evt_a", pi, "re_a", 2000), headers=GOOD
    )
    updated = _refund_event("evt_a_upd", pi, "re_a", 2000).replace(
        "refund.created", "refund.updated"
    )
    await api.post("/webhooks/stripe", content=updated, headers=GOOD)
    assert await _refunds(db, payment.id) == 2
    amounts = (
        (
            await db.execute(
                select(Payment.amount_cents)
                .where(Payment.parent_payment_id == payment.id)
                .order_by(Payment.amount_cents)
            )
        )
        .scalars()
        .all()
    )
    assert list(amounts) == [1000, 2000]


async def test_failed_stripe_side_refund_retains_failure_without_posting(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _entitlement_payment(db, 5000)
    body = _refund_event("evt_fail", str(payment.provider_ref), "re_fail", 2000, status="failed")
    assert (await api.post("/webhooks/stripe", content=body, headers=GOOD)).status_code == 200
    assert await _refunds(db, payment.id) == 1
    refund = (
        await db.execute(select(Payment).where(Payment.provider_ref == "re_fail"))
    ).scalar_one()
    assert refund.status == "failed" and refund.credit_note is None and refund.paid_at is None


async def test_stripe_side_refund_skips_one_we_already_recorded(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    ours = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 2000}, headers=retry_key()
    )
    assert ours.status_code == 200
    our_ref = (
        await db.execute(select(Payment.provider_ref).where(Payment.id == ours.json()["refund_id"]))
    ).scalar_one()
    pi = str(
        (await db.execute(select(Payment.provider_ref).where(Payment.id == pay_id))).scalar_one()
    )
    for event_id, refund_id, amount in [
        ("evt_ours", str(our_ref), 2000),
        ("evt_dash", "re_dash", 1500),
    ]:
        body = _refund_event(event_id, pi, refund_id, amount)
        assert (await api.post("/webhooks/stripe", content=body, headers=GOOD)).status_code == 200
    assert await _refunds(db, pay_id) == 2


async def test_used_package_cannot_be_refunded(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    payment = await _entitlement_payment(db, 5600)
    package = Package(
        id=new_id("package"),
        business_id=BIZ,
        client_id=payment.client_id,
        item_id="it_pkg5",
        sessions_total=5,
        status="active",
        payment_id=payment.id,
    )
    db.add(package)
    await db.flush()
    await ledger.post_payment(db, payment)
    for _ in range(2):
        await ledger.post_consumption(db, package)
    # the refused refund rolls back, which expires the loaded payment
    url = f"/v1/payments/{payment.id}"
    res = await as_owner.post(f"{url}/refund", json={}, headers=retry_key())
    assert res.status_code == 409
    assert res.json()["error"] == "package_used"
    preview = ok(await as_owner.get(f"{url}/refund-preview")).json()
    assert preview["blocked"] == "package_used"
    assert preview["refund_cents"] == 0 and preview["parts"] == []


async def test_pending_refund_posts_only_when_succeeded(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    invoice_id, payment_id = await _paid_invoice(as_owner, db)
    gateway.refund_status = "pending"
    url = f"/v1/payments/{payment_id}/refund"
    response = await as_owner.post(url, json={"amount_cents": 2800}, headers=retry_key())
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "pending"
    assert response.json()["credit_note"] is None
    assert await ledger.collected(db, BIZ, "invoice", invoice_id) == (11200, False)
    assert (
        await as_owner.post(url, json={"amount_cents": 1000}, headers=retry_key())
    ).status_code == 409
    refund = await db.get(Payment, response.json()["refund_id"])
    payment = await db.get(Payment, payment_id)
    assert refund is not None and payment is not None
    for event_id, status in [
        ("evt_complete", "succeeded"),
        ("evt_stale", "pending"),
        ("evt_duplicate", "succeeded"),
    ]:
        body = _refund_event(
            event_id, str(payment.provider_ref), str(refund.provider_ref), 2800, status=status
        )
        result = await api.post("/webhooks/stripe", content=body, headers=GOOD)
        assert result.status_code == 200, result.text
    await db.refresh(refund)
    assert refund.status == "succeeded" and refund.credit_note is not None
    assert await _refunds(db, payment_id) == 1
    assert await ledger.collected(db, BIZ, "invoice", invoice_id) == (8400, True)
    assert await _invoice_net(db, invoice_id, "revenue") == -7500


async def test_failed_refund_can_be_retried_without_reversing_money(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    invoice_id, payment_id = await _paid_invoice(as_owner, db)
    gateway.refund_status = "failed"
    url = f"/v1/payments/{payment_id}/refund"
    failed = await as_owner.post(url, json={"amount_cents": 2800}, headers=retry_key())
    assert failed.status_code == 200 and failed.json()["status"] == "failed"
    assert failed.json()["credit_note"] is None
    assert await ledger.collected(db, BIZ, "invoice", invoice_id) == (11200, False)
    gateway.refund_status = "succeeded"
    retry = await as_owner.post(url, json={"amount_cents": 2800}, headers=retry_key())
    assert retry.status_code == 200 and retry.json()["status"] == "succeeded"
    assert retry.json()["refund_id"] != failed.json()["refund_id"]
    assert await ledger.collected(db, BIZ, "invoice", invoice_id) == (8400, True)


async def test_pending_refund_retains_notification_opt_out(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
    email: FakeEmailSender,
) -> None:
    _, payment_id = await _paid_invoice(as_owner, db)
    gateway.refund_status = "pending"
    response = await as_owner.post(
        f"/v1/payments/{payment_id}/refund",
        json={"amount_cents": 2800, "notify": False},
        headers=retry_key(),
    )
    assert response.status_code == 200
    refund = await db.get(Payment, response.json()["refund_id"])
    payment = await db.get(Payment, payment_id)
    assert refund is not None and payment is not None and refund.refund_notify is False
    email.sent.clear()
    body = _refund_event("evt_no_email", str(payment.provider_ref), str(refund.provider_ref), 2800)
    result = await api.post("/webhooks/stripe", content=body, headers=GOOD)
    assert result.status_code == 200, result.text
    assert email.sent == []
    await db.refresh(refund)
    assert refund.status == "succeeded"


async def _settled_charge(db: AsyncSession, pi: str, *, client: str) -> Payment:
    row = Payment(
        id=f"pay_{pi}",
        business_id=BIZ,
        client_id=client,
        kind="payment",
        amount_cents=8000,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref=pi,
        status="succeeded",
        paid_at=clock.now(),
    )
    db.add(row)
    await db.flush()
    return row


def _refund_object(pi: str, status: str) -> dict[str, object]:
    return {"id": f"re_{pi}", "payment_intent": pi, "amount": 8000, "status": status}


async def test_a_refund_that_fails_later_retains_its_credit_note_and_tells_the_client(
    api: httpx.AsyncClient, db: AsyncSession, sms: FakeSmsSender
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    inv_id = await sent_invoice(db, number=9100, total=8000)
    payment = await _settled_charge(db, "pi_bounce", client=cid)
    payment.invoice_id = inv_id
    await db.flush()
    await ledger.post_payment(db, payment)
    await stripe_event(api, "refund.created", _refund_object("pi_bounce", "succeeded"))
    refund = await payment_by_ref(db, "re_pi_bounce")
    assert refund.credit_note == "CN-9100-1"
    sent = len(sms.sent)
    await stripe_event(api, "refund.updated", _refund_object("pi_bounce", "failed"))
    refund = await payment_by_ref(db, "re_pi_bounce")
    assert refund.status == "failed" and refund.credit_note == "CN-9100-1"
    invoice = await db.get(Invoice, inv_id)
    assert invoice is not None and (await ledger.invoice_state(db, invoice))[0] == "paid"
    assert len(sms.sent) == sent + 1
    assert sms.sent[-1].body.startswith("Your bank could not complete the refund")
    assert await next_credit_note(db, payment) == "CN-9100-2"


async def test_a_payment_whose_bank_turned_down_a_refund_takes_no_other(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    inv_id = await sent_invoice(db, number=9102, total=8000)
    payment = await _settled_charge(db, "pi_refused", client=cid)
    payment.invoice_id = inv_id
    await db.flush()
    await ledger.post_payment(db, payment)
    await stripe_event(api, "refund.created", _refund_object("pi_refused", "succeeded"))
    await stripe_event(api, "refund.failed", _refund_object("pi_refused", "failed"))
    preview = ok(await as_owner.get(f"/v1/payments/{payment.id}/refund-preview")).json()
    refused = await as_owner.post(
        f"/v1/payments/{payment.id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert preview["blocked"] == refused.json()["error"] == "refund_refused"
    assert refused.status_code == 409
    assert preview["left_cents"] == 8000 and preview["refund_cents"] == 0
    assert gateway.refunds == []


async def test_a_succeeded_snapshot_arriving_after_the_failure_keeps_the_refund_failed(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    inv_id = await sent_invoice(db, number=9101, total=8000)
    payment = await _settled_charge(db, "pi_late", client=cid)
    payment.invoice_id = inv_id
    await db.flush()
    await ledger.post_payment(db, payment)
    await stripe_event(api, "refund.created", _refund_object("pi_late", "succeeded"))
    await stripe_event(api, "refund.failed", _refund_object("pi_late", "failed"))
    await stripe_event(api, "refund.updated", _refund_object("pi_late", "succeeded"))
    refund = await payment_by_ref(db, "re_pi_late")
    assert refund.status == "failed"
    invoice = await db.get(Invoice, inv_id)
    assert invoice is not None and (await ledger.invoice_state(db, invoice))[0] == "paid"


async def test_a_refund_that_fails_later_restores_the_gift_card_it_voided(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    payment = await _settled_charge(db, "pi_gcfail", client=cid)
    card = GiftCard(
        id="gc_fail",
        business_id=BIZ,
        code="FAIL-0001",
        initial_cents=8000,
        status="active",
        payment_id=payment.id,
        purchaser_client_id=cid,
    )
    db.add(card)
    await db.flush()
    await ledger.post_payment(db, payment)
    await stripe_event(api, "refund.created", _refund_object("pi_gcfail", "succeeded"))
    assert await column(db, "gift_cards", "gc_fail", "status") == "void"
    await stripe_event(api, "refund.updated", _refund_object("pi_gcfail", "failed"))
    assert await column(db, "gift_cards", "gc_fail", "status") == "active"
    assert await ledger.gift_card_balance(db, card) == 8000


async def test_failed_earlier_refund_does_not_reuse_a_later_credit_note(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    inv_id = await sent_invoice(db, number=99002, total=8000)
    paid = await _settled_charge(db, "pi_number_gap", client=cid)
    paid.invoice_id = inv_id
    await db.flush()
    await ledger.post_payment(db, paid)
    first = _refund_object("pi_number_gap", "succeeded") | {"amount": 1000}
    second = first | {"id": "re_number_gap_second"}
    await stripe_event(api, "refund.created", first)
    await stripe_event(api, "refund.created", second)
    await stripe_event(api, "refund.updated", first | {"status": "failed"})
    assert await next_credit_note(db, paid) == "CN-99002-3"


async def test_refund_requires_a_retry_key_before_calling_provider(
    as_owner: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    _, payment_id = await _paid_invoice(as_owner, db)
    before = len(gateway.refunds)
    response = await as_owner.post(f"/v1/payments/{payment_id}/refund", json={"amount_cents": 100})
    assert response.status_code == 422
    assert len(gateway.refunds) == before


async def test_a_refund_that_fails_later_forfeits_the_deposit_again(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    booking = await booking_off_the_ledger(db)
    deposit = Payment(
        id="pay_forfeit_bounce",
        business_id=BIZ,
        client_id=await client_id(db),
        kind="deposit",
        booking_id=booking.id,
        amount_cents=2000,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref="pi_forfeit_bounce",
        status="succeeded",
        paid_at=clock.now(),
    )
    db.add(deposit)
    await db.flush()
    await ledger.post_payment(db, deposit)
    await ledger.post_forfeit(db, booking)
    refund = {"id": "re_forfeit_bounce", "payment_intent": "pi_forfeit_bounce", "amount": 2000}

    async def revenue() -> int:
        return await ledger.subject_balance(
            db, BIZ, category="revenue", subject_type="booking", subject_id=booking.id
        )

    await stripe_event(api, "refund.created", refund | {"status": "succeeded"})
    assert await revenue() == 0
    await stripe_event(api, "refund.updated", refund | {"status": "failed"})
    assert await revenue() == -2000
    assert await ledger.deposit_held(db, booking) == 0
    await db.refresh(booking)
    assert booking.deposit_status == "forfeited"
    await stripe_event(api, "refund.created", refund | {"id": "re_again", "status": "succeeded"})
    assert await revenue() == 0


async def test_a_refund_failed_event_puts_the_money_back(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    inv_id = await sent_invoice(db, number=9101, total=8000)
    payment = await _settled_charge(db, "pi_refund_failed", client=cid)
    payment.invoice_id = inv_id
    await db.flush()
    await ledger.post_payment(db, payment)
    await stripe_event(api, "refund.created", _refund_object("pi_refund_failed", "succeeded"))
    await stripe_event(api, "refund.failed", _refund_object("pi_refund_failed", "failed"))
    refund = await payment_by_ref(db, "re_pi_refund_failed")
    assert refund.status == "failed"
    invoice = await db.get(Invoice, inv_id)
    assert invoice is not None and (await ledger.invoice_state(db, invoice))[0] == "paid"


# Stripe cancels only a refund waiting on an action, which to the business didn't go through either
@pytest.mark.parametrize("stripe_status", ["failed", "canceled"])
async def test_a_pending_refund_that_fails_alerts_the_owners_and_not_the_client(
    api: httpx.AsyncClient,
    db: AsyncSession,
    push: FakePushSender,
    sms: FakeSmsSender,
    email: FakeEmailSender,
    stripe_status: str,
) -> None:
    await enable_payments(db)
    cid = await client_id(db)
    payment = await _settled_charge(db, "pi_refund_stalled", client=cid)
    db.add(
        Device(id="dvt_refund", business_id=BIZ, user_id="us_dev", token="ExpoRef", platform="ios")
    )
    await db.flush()
    await db.execute(
        update(Business).where(Business.id == BIZ).values(billing_email="owner@birchbark.ca")
    )
    texts = len(sms.sent)
    await stripe_event(api, "refund.created", _refund_object("pi_refund_stalled", "pending"))
    await stripe_event(api, "refund.updated", _refund_object("pi_refund_stalled", stripe_status))
    refund = await payment_by_ref(db, "re_pi_refund_stalled")
    assert refund.status == "failed"
    alerts = [p for p in push.sent if "didn't go through" in p.body]
    assert len(alerts) == 1 and alerts[0].data["payment_id"] == payment.id
    assert len(sms.sent) == texts
    [mail] = [e for e in email.sent if "refund didn't go through" in e.subject]
    assert mail.to == "owner@birchbark.ca" and "/payments/refunds" in mail.body


async def test_sandbox_refund_refusals_reach_the_refund_with_their_retry_keys(
    as_owner: httpx.AsyncClient, db: AsyncSession, factory: Factory, gateway: FakePaymentGateway
) -> None:
    _, payment_id = await _paid_invoice(as_owner, db)
    path = f"/v1/payments/{payment_id}/refund"
    partial = await as_owner.post(
        path, json={"amount_cents": 500, "notify": False}, headers=retry_key()
    )
    assert partial.status_code == 200, partial.text
    over = {"amount_cents": 11200, "notify": False}
    assert (await as_owner.post(path, json=over)).status_code == 422
    refused = await as_owner.post(path, json=over, headers=retry_key())
    assert refused.status_code == 409, refused.text
    assert refused.json()["error"] != "invalid_request"
    other = await factory.business()
    owner = await db.get(User, OWNER_USER)
    assert owner is not None
    await factory.staff(business=other, user=owner, role="owner")
    await db.commit()
    before = len(gateway.refunds)
    foreign = await as_owner.post(
        path, json={"notify": False}, headers={"X-Business-Id": other.id, **retry_key()}
    )
    assert foreign.status_code == 404, foreign.text
    assert foreign.json()["error"] == "not_found"
    assert len(gateway.refunds) == before
    assert await _refunds(db, payment_id) == 1
