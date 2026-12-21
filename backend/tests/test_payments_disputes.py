"""Disputes: lost ones unwind only what a sale carries, and evidence goes to the bank once."""

import json
from collections.abc import Mapping, Sequence
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.ids import new_id
from clientbridge.models.assistant import Proposal
from clientbridge.models.billing import Invoice
from clientbridge.models.business import Business
from clientbridge.models.catalog import GiftCard, Package
from clientbridge.models.clients import Client
from clientbridge.models.payments import DisputeStatus, Payment
from clientbridge.models.platform import Audit, Device
from clientbridge.models.scheduling import Booking, Slot
from clientbridge.services import ledger
from clientbridge.services.tax import TaxResult
from tests.conftest import (
    BIZ,
    Factory,
    FakeEmailSender,
    FakePaymentGateway,
    FakePushSender,
    FakeSmsSender,
)
from tests.helpers import STRIPE as GOOD
from tests.helpers import (
    booking_off_the_ledger,
    business_balance,
    card_pay,
    client_id,
    enable_payments,
    owner_balance,
    settle,
)
from tests.helpers import key as retry_key


async def _paid_invoice(api: httpx.AsyncClient, db: AsyncSession) -> tuple[str, str]:
    """A $100 + $12 tax invoice, paid in full by card and settled."""
    await enable_payments(db)
    inv = Invoice(
        id=new_id("invoice"),
        business_id=BIZ,
        client_id=await client_id(db),
        number=9800,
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
    await settle(api, db, pay_id)
    return inv.id, pay_id


async def _invoice_net(db: AsyncSession, inv_id: str, category: str) -> int:
    return await ledger.subject_balance(
        db, BIZ, category=category, subject_type="invoice", subject_id=inv_id
    )


async def _purchase(db: AsyncSession, amount: int, booking_id: str | None = None) -> Payment:
    payment = Payment(
        id=new_id("payment"),
        business_id=BIZ,
        client_id=await client_id(db),
        kind="deposit" if booking_id else "payment",
        booking_id=booking_id,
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


def _dispute(
    event_id: str,
    pi: str,
    status: str,
    amount: int,
    event: str = "closed",
    txns: Sequence[Mapping[str, object]] | None = None,
    dispute: str | None = None,
) -> str:
    obj: dict[str, object] = {
        "id": dispute or f"du_{event_id}",
        "payment_intent": pi,
        "amount": amount,
        "status": status,
    }
    if txns is not None:
        obj["balance_transactions"] = txns
    return json.dumps({"id": event_id, "type": f"charge.dispute.{event}", "data": {"object": obj}})


def _at_stripe(gateway: FakePaymentGateway, event: str, status: str | None = None) -> str:
    """Stripe holds the event's dispute, in its status now, for the app to read back."""
    dispute = json.loads(event)["data"]["object"]
    gateway.objects[(None, "dispute", dispute["id"])] = {
        **dispute,
        "status": status or dispute["status"],
    }
    return event


async def _loss(db: AsyncSession) -> int:
    return await business_balance(db, "loss")


async def _intent(db: AsyncSession, payment_id: str) -> str:
    pi = await db.scalar(select(Payment.provider_ref).where(Payment.id == payment_id))
    assert pi is not None
    return pi


async def test_a_dispute_lost_after_a_full_refund_is_a_loss_not_negative_sales(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    refund = await as_owner.post(f"/v1/payments/{pay_id}/refund", json={}, headers=retry_key())
    assert refund.status_code == 200, refund.text
    before = await _loss(db)
    lost = _dispute("evt_lost_after_refund", await _intent(db, pay_id), "lost", 11200)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    assert await _invoice_net(db, inv_id, "revenue") == 0
    assert await _invoice_net(db, inv_id, "tax") == 0
    assert await _loss(db) - before == 11200
    again = await api.post("/webhooks/stripe", content=lost, headers=GOOD)
    assert again.status_code == 200
    assert await _loss(db) - before == 11200


async def test_a_dispute_lost_after_a_partial_refund_unwinds_the_rest_and_loses_the_overlap(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    refund = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 5600}, headers=retry_key()
    )
    assert refund.status_code == 200, refund.text
    before = await _loss(db)
    lost = _dispute("evt_lost_after_part", await _intent(db, pay_id), "lost", 11200)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    assert await _invoice_net(db, inv_id, "revenue") == 0
    assert await _invoice_net(db, inv_id, "tax") == 0
    assert await _loss(db) - before == 5600


async def test_a_lost_dispute_that_reinstates_the_refunded_part_loses_only_the_rest(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    """Stripe disputes the whole charge after a partial refund and gives the refunded part back."""
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    refund = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 5600}, headers=retry_key()
    )
    assert refund.status_code == 200, refund.text
    loss, stripe = await _loss(db), await business_balance(db, "stripe")
    pi = await _intent(db, pay_id)
    pulled = {"id": "txn_whole_out", "amount": -11200, "fee": 1500, "net": -12700}
    back = {"id": "txn_part_back", "amount": 5600, "fee": 0, "net": 5600}
    lost = _dispute("evt_whole_lost", pi, "lost", 11200, txns=[pulled], dispute="du_whole")
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    assert await _loss(db) - loss == 5600
    for event_id in ("evt_part_back", "evt_part_back_again"):
        reinstated = _dispute(
            event_id, pi, "lost", 11200, "funds_reinstated", [pulled, back], dispute="du_whole"
        )
        response = await api.post("/webhooks/stripe", content=reinstated, headers=GOOD)
        assert response.status_code == 200
        assert await _loss(db) == loss
        assert await business_balance(db, "stripe") == stripe - 12700 + 5600
    assert await _invoice_net(db, inv_id, "revenue") == 0
    assert await _invoice_net(db, inv_id, "tax") == 0


async def test_a_dispute_lost_on_a_part_used_gift_card_loses_the_used_part(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    payment = await _purchase(db, 5000)
    card = GiftCard(
        id=new_id("gift_card"),
        business_id=BIZ,
        code="DISPUTE-GC-01",
        initial_cents=5000,
        status="active",
        payment_id=payment.id,
    )
    db.add(card)
    await db.flush()
    await ledger.post_payment(db, payment)
    await ledger.post_redemption(db, card, 3000)
    before = await _loss(db)
    lost = _dispute("evt_lost_card", await _intent(db, payment.id), "lost", 5000)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    await db.refresh(card)
    assert await ledger.gift_card_balance(db, card) == 0
    assert card.status == "void"
    assert await _loss(db) - before == 3000


async def test_a_dispute_lost_on_a_forfeited_deposit_takes_back_the_forfeit(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    booking = await booking_off_the_ledger(db)
    deposit = await _purchase(db, 2000, booking.id)
    await ledger.post_payment(db, deposit)
    await ledger.post_forfeit(db, booking)
    lost = _dispute("evt_lost_deposit", await _intent(db, deposit.id), "lost", 2000)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    await db.refresh(booking)
    assert await ledger.deposit_held(db, booking) == 0
    revenue = await ledger.subject_balance(
        db, BIZ, category="revenue", subject_type="booking", subject_id=booking.id
    )
    assert revenue == 0
    assert booking.deposit_status == "refunded"


async def test_an_open_or_lost_dispute_refuses_a_refund_and_a_won_one_allows_it(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    opened = _dispute("evt_open_refund", pi, "needs_response", 11200, "created")
    assert (await api.post("/webhooks/stripe", content=opened, headers=GOOD)).status_code == 200
    res = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert res.status_code == 409, res.text
    assert res.json()["error"] == "payment_disputed"
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.status_code == 200
    assert preview.json()["blocked"] is not None
    won = _dispute("evt_won_refund", pi, "won", 11200)
    assert (await api.post("/webhooks/stripe", content=won, headers=GOOD)).status_code == 200
    res = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert res.status_code == 200, res.text


async def test_an_open_dispute_is_not_counted_as_money_a_client_owes(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    async def awaiting() -> int:
        res = await as_owner.get("/v1/dashboard/summary")
        assert res.status_code == 200, res.text
        return res.json()["awaiting_payment_cents"]

    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    payer = await client_id(db)

    async def owed_by_payer() -> int:
        return await owner_balance(db, "client", payer, "receivable")

    before, receivable = await awaiting(), await owed_by_payer()
    pulled = [{"id": "txn_owed_out", "amount": -11200, "fee": 1500, "net": -12700}]
    opened = _dispute(
        "evt_open_owed", pi, "needs_response", 11200, "created", pulled, dispute="du_owed"
    )
    assert (await api.post("/webhooks/stripe", content=opened, headers=GOOD)).status_code == 200
    assert await owed_by_payer() - receivable == 11200
    assert await awaiting() == before
    lost = _dispute("evt_lost_owed", pi, "lost", 11200, txns=pulled, dispute="du_owed")
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    assert await owed_by_payer() == receivable
    assert await awaiting() == before


async def test_an_inquiry_alerts_staff_once_and_books_nothing(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender, gateway: FakePaymentGateway
) -> None:
    payment = await _purchase(db, 4500)
    db.add(Device(id="dvt_inq", business_id=BIZ, user_id="us_dev", token="ExpoInq", platform="ios"))
    await db.flush()
    before = await business_balance(db, "stripe")
    asked = _dispute(
        "evt_inq_alert", await _intent(db, payment.id), "warning_needs_response", 4500, "created"
    )
    _at_stripe(gateway, asked)
    for _ in range(2):
        assert (await api.post("/webhooks/stripe", content=asked, headers=GOOD)).status_code == 200
    alerts = [p for p in push.sent if "bank asked" in p.body]
    assert len(alerts) == 1
    assert await business_balance(db, "stripe") == before


async def test_an_inquiry_shows_until_it_closes_and_a_refund_stays_possible(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    asked = json.loads(_dispute("evt_inq_open", pi, "warning_needs_response", 11200, "created"))
    asked["data"]["object"]["evidence_details"] = {"due_by": 1792000000}
    res = await api.post(
        "/webhooks/stripe", content=_at_stripe(gateway, json.dumps(asked)), headers=GOOD
    )
    assert res.status_code == 200
    payment = await db.get(Payment, pay_id)
    assert payment is not None
    await db.refresh(payment)
    assert payment.dispute_status is None
    assert payment.dispute_respond_by is not None
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.json()["blocked"] is None
    closed = _dispute("evt_inq_closed", pi, "warning_closed", 11200)
    for _ in range(2):
        assert (await api.post("/webhooks/stripe", content=closed, headers=GOOD)).status_code == 200
    await db.refresh(payment)
    assert (payment.dispute_status, payment.dispute_respond_by) == (None, None)


async def test_an_answered_inquiry_stops_asking_for_a_reply_and_its_escalation_asks_again(
    api: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    payment = await _purchase(db, 4500)
    pi = await _intent(db, payment.id)
    asked = json.loads(_dispute("evt_ans_open", pi, "warning_needs_response", 4500, "created"))
    asked["data"]["object"]["evidence_details"] = {"due_by": 1792000000}
    res = await api.post(
        "/webhooks/stripe", content=_at_stripe(gateway, json.dumps(asked)), headers=GOOD
    )
    assert res.status_code == 200
    await db.refresh(payment)
    assert payment.dispute_respond_by is not None
    answered = _dispute("evt_ans_reply", pi, "warning_under_review", 4500)
    for _ in range(2):
        res = await api.post("/webhooks/stripe", content=answered, headers=GOOD)
        assert res.status_code == 200
    await db.refresh(payment)
    assert (payment.dispute_status, payment.dispute_respond_by) == (None, None)
    escalated = json.loads(_dispute("evt_ans_escalate", pi, "needs_response", 4500))
    escalated["data"]["object"]["evidence_details"] = {"due_by": 1793000000}
    res = await api.post("/webhooks/stripe", content=json.dumps(escalated), headers=GOOD)
    assert res.status_code == 200
    await db.refresh(payment)
    assert payment.dispute_status == "needs_response"
    assert payment.dispute_respond_by is not None


async def test_an_inquiry_opening_delivered_after_its_answer_or_close_asks_for_nothing(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender, gateway: FakePaymentGateway
) -> None:
    db.add(
        Device(id="dvt_late", business_id=BIZ, user_id="us_dev", token="ExpoLate", platform="ios")
    )
    for key, status, event in (
        ("ans", "warning_under_review", "updated"),
        ("cls", "warning_closed", "closed"),
    ):
        payment = await _purchase(db, 4500)
        pi = await _intent(db, payment.id)
        dispute = f"du_late_{key}"
        opened = json.loads(
            _dispute(
                f"evt_late_{key}", pi, "warning_needs_response", 4500, "created", dispute=dispute
            )
        )
        opened["data"]["object"]["evidence_details"] = {"due_by": 1792000000}
        late = _at_stripe(gateway, json.dumps(opened), status)
        moved = _dispute(f"evt_late_{key}_moved", pi, status, 4500, event, dispute=dispute)
        for body in (moved, late):
            assert (
                await api.post("/webhooks/stripe", content=body, headers=GOOD)
            ).status_code == 200
        await db.refresh(payment)
        assert (payment.dispute_status, payment.dispute_respond_by) == (None, None)
    assert [p.body for p in push.sent if "bank asked" in p.body] == []


async def test_an_escalated_inquiry_keeps_its_dispute_when_the_inquiry_closes(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _purchase(db, 4500)
    pi = await _intent(db, payment.id)
    opened = json.loads(_dispute("evt_esc_open", pi, "needs_response", 4500, "created"))
    opened["data"]["object"]["evidence_details"] = {"due_by": 1792000000}
    res = await api.post("/webhooks/stripe", content=json.dumps(opened), headers=GOOD)
    assert res.status_code == 200
    stale = _dispute("evt_esc_stale", pi, "warning_closed", 4500)
    assert (await api.post("/webhooks/stripe", content=stale, headers=GOOD)).status_code == 200
    await db.refresh(payment)
    assert payment.dispute_status == "needs_response"
    assert payment.dispute_respond_by is not None


async def test_a_lost_dispute_leaves_nothing_to_refund(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    lost = _dispute("evt_lost_nothing_left", await _intent(db, pay_id), "lost", 11200)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    preview = (await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")).json()
    assert (preview["blocked"], preview["left_cents"], preview["refund_cents"]) == (
        "dispute_lost",
        0,
        0,
    )
    res = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert res.status_code == 409, res.text
    assert res.json()["error"] == "dispute_lost"


async def test_a_prevented_dispute_books_nothing_and_leaves_the_payment_refundable(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _purchase(db, 4500)
    before = await business_balance(db, "stripe")
    intent = await _intent(db, payment.id)
    for verb in ("created", "closed"):
        event = _dispute(f"evt_prevented_{verb}", intent, "prevented", 4500, verb)
        assert (await api.post("/webhooks/stripe", content=event, headers=GOOD)).status_code == 200
    assert await business_balance(db, "stripe") == before
    await db.refresh(payment)
    assert payment.dispute_status is None


async def test_a_lost_dispute_reads_as_money_back_not_lower_sales(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    day = clock.now().date().isoformat()

    async def income() -> dict[str, int]:
        res = await as_owner.get(f"/v1/reports/summary?start={day}&end={day}")
        assert res.status_code == 200, res.text
        return res.json()["income"]

    before = await income()
    lost = _dispute("evt_lost_report", await _intent(db, pay_id), "lost", 11200)
    assert (await api.post("/webhooks/stripe", content=lost, headers=GOOD)).status_code == 200
    after = await income()
    assert after["sales_cents"] == before["sales_cents"]
    assert after["refunds_cents"] - before["refunds_cents"] == 10000


async def test_a_refund_a_dispute_canceled_tells_staff_not_to_pay_it_back_and_texts_nobody(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    push: FakePushSender,
    sms: FakeSmsSender,
    email: FakeEmailSender,
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    db.add(
        Device(id="dvt_dsp_ref", business_id=BIZ, user_id="us_dev", token="ExpoDr", platform="ios")
    )
    await db.execute(
        update(Business).where(Business.id == BIZ).values(billing_email="owner@birchbark.ca")
    )
    await db.flush()
    refund = {"id": "re_dsp_cancel", "payment_intent": pi, "amount": 1000, "status": "succeeded"}
    created = {"id": "evt_dsp_ref_new", "type": "refund.created", "data": {"object": refund}}
    assert (
        await api.post("/webhooks/stripe", content=json.dumps(created), headers=GOOD)
    ).status_code == 200
    opened = _dispute("evt_dsp_ref_open", pi, "needs_response", 11200, "created")
    assert (await api.post("/webhooks/stripe", content=opened, headers=GOOD)).status_code == 200
    texts = len(sms.sent)
    canceled = {
        **refund,
        "status": "failed",
        "failure_reason": "charge_for_pending_refund_disputed",
    }
    failed = {"id": "evt_dsp_ref_fail", "type": "refund.failed", "data": {"object": canceled}}
    for _ in range(2):
        res = await api.post("/webhooks/stripe", content=json.dumps(failed), headers=GOOD)
        assert res.status_code == 200
    row = await db.scalar(select(Payment).where(Payment.provider_ref == "re_dsp_cancel"))
    assert row is not None and row.status == "canceled"
    alerts = [p for p in push.sent if "re_" not in p.body and "$10.00" in p.body]
    assert [p.body for p in alerts] == [
        "A refund of $10.00 was canceled because the client disputed the payment. "
        "Don't return the money another way while the dispute is open."
    ]
    assert alerts[0].data == {"type": "dispute", "payment_id": pay_id, "business_id": BIZ}
    [mail] = [e for e in email.sent if "canceled by a dispute" in e.subject]
    assert mail.to == "owner@birchbark.ca" and "return the money another way" in mail.body
    assert mail.html is not None and "A refund was canceled by a dispute" in mail.html
    assert "/payments/refunds?view=disputes" in mail.body
    assert "Refund it again" not in mail.body
    assert len(sms.sent) == texts


async def test_a_pending_refund_a_dispute_canceled_tells_staff_and_texts_nobody(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    push: FakePushSender,
    sms: FakeSmsSender,
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    db.add(
        Device(id="dvt_dsp_pend", business_id=BIZ, user_id="us_dev", token="ExpoDp", platform="ios")
    )
    await db.flush()
    refund = {"id": "re_dsp_pending", "payment_intent": pi, "amount": 1000, "status": "pending"}
    created = {"id": "evt_dsp_pend_new", "type": "refund.created", "data": {"object": refund}}
    opened = _dispute("evt_dsp_pend_open", pi, "needs_response", 11200, "created")
    for event in (json.dumps(created), opened):
        assert (await api.post("/webhooks/stripe", content=event, headers=GOOD)).status_code == 200
    row = await db.scalar(select(Payment).where(Payment.provider_ref == "re_dsp_pending"))
    assert row is not None and row.status == "pending"
    texts = len(sms.sent)
    canceled = {
        **refund,
        "status": "failed",
        "failure_reason": "charge_for_pending_refund_disputed",
    }
    failed = {"id": "evt_dsp_pend_fail", "type": "refund.failed", "data": {"object": canceled}}
    for _ in range(2):
        res = await api.post("/webhooks/stripe", content=json.dumps(failed), headers=GOOD)
        assert res.status_code == 200
    await db.refresh(row)
    assert row.status == "canceled"
    alerts = [p for p in push.sent if "$10.00" in p.body]
    assert [p.body for p in alerts] == [
        "A refund of $10.00 was canceled because the client disputed the payment. "
        "Don't return the money another way while the dispute is open."
    ]
    assert alerts[0].data == {"type": "dispute", "payment_id": pay_id, "business_id": BIZ}
    assert len(sms.sent) == texts
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.json()["blocked"] == "payment_disputed"


async def test_a_dispute_lost_after_it_canceled_a_refund_unwinds_the_sale_once(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    inv_id, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    loss = await _loss(db)
    refund = {"id": "re_dsp_lost", "payment_intent": pi, "amount": 1000, "status": "succeeded"}
    created = {"id": "evt_dsp_lost_new", "type": "refund.created", "data": {"object": refund}}
    canceled = {
        **refund,
        "status": "failed",
        "failure_reason": "charge_for_pending_refund_disputed",
    }
    failed = {"id": "evt_dsp_lost_fail", "type": "refund.failed", "data": {"object": canceled}}
    pulled = [{"id": "txn_dsp_lost_out", "amount": -11200, "fee": 1500, "net": -12700}]
    events = [
        json.dumps(created),
        _dispute("evt_dsp_lost_open", pi, "needs_response", 11200, "created", pulled, "du_dsp_l"),
        json.dumps(failed),
        _dispute("evt_dsp_lost_lost", pi, "lost", 11200, "closed", pulled, "du_dsp_l"),
    ]
    for event in events:
        assert (await api.post("/webhooks/stripe", content=event, headers=GOOD)).status_code == 200
    row = await db.scalar(select(Payment).where(Payment.provider_ref == "re_dsp_lost"))
    assert row is not None and row.status == "canceled"
    # the canceled refund came back, so the dispute takes the whole sale and nothing is lost twice
    for category in ("revenue", "tax", "receivable"):
        assert (category, await _invoice_net(db, inv_id, category)) == (category, 0)
    assert await _loss(db) == loss
    again = await api.post("/webhooks/stripe", content=events[-1], headers=GOOD)
    assert again.status_code == 200
    assert await _loss(db) == loss


async def test_a_won_dispute_lets_the_refund_it_canceled_be_made_again(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    refund = {"id": "re_dsp_again", "payment_intent": pi, "amount": 1000, "status": "succeeded"}
    created = {"id": "evt_dsp_again_new", "type": "refund.created", "data": {"object": refund}}
    canceled = {
        **refund,
        "status": "failed",
        "failure_reason": "charge_for_pending_refund_disputed",
    }
    failed = {"id": "evt_dsp_again_fail", "type": "refund.failed", "data": {"object": canceled}}
    events = [
        json.dumps(created),
        _dispute("evt_dsp_again_open", pi, "needs_response", 11200, "created"),
        json.dumps(failed),
    ]
    for event in events:
        assert (await api.post("/webhooks/stripe", content=event, headers=GOOD)).status_code == 200
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.json()["blocked"] == "payment_disputed"
    won = _dispute("evt_dsp_again_won", pi, "won", 11200)
    assert (await api.post("/webhooks/stripe", content=won, headers=GOOD)).status_code == 200
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.json()["blocked"] is None
    res = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert res.status_code == 200, res.text


async def test_a_won_dispute_keeps_a_refund_the_bank_turned_down_blocked(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    _, pay_id = await _paid_invoice(as_owner, db)
    pi = await _intent(db, pay_id)
    refund = {"id": "re_dsp_bank", "payment_intent": pi, "amount": 1000, "status": "succeeded"}
    created = {"id": "evt_dsp_bank_new", "type": "refund.created", "data": {"object": refund}}
    bounced = {**refund, "status": "failed", "failure_reason": "expired_or_canceled_card"}
    failed = {"id": "evt_dsp_bank_fail", "type": "refund.failed", "data": {"object": bounced}}
    events = [
        json.dumps(created),
        json.dumps(failed),
        _dispute("evt_dsp_bank_open", pi, "needs_response", 11200, "created"),
        _dispute("evt_dsp_bank_won", pi, "won", 11200),
    ]
    for event in events:
        assert (await api.post("/webhooks/stripe", content=event, headers=GOOD)).status_code == 200
    row = await db.scalar(select(Payment).where(Payment.provider_ref == "re_dsp_bank"))
    assert row is not None and row.status == "failed"
    preview = await as_owner.get(f"/v1/payments/{pay_id}/refund-preview")
    assert preview.json()["blocked"] == "refund_refused"
    res = await as_owner.post(
        f"/v1/payments/{pay_id}/refund", json={"amount_cents": 1000}, headers=retry_key()
    )
    assert res.status_code == 409 and res.json()["error"] == "refund_refused"


async def _held_card(db: AsyncSession, code: str) -> tuple[GiftCard, str]:
    """A $50 card bought by card, with $20 spent, and its purchase's payment intent."""
    await enable_payments(db)
    payment = await _purchase(db, 5000)
    card = GiftCard(
        id=new_id("gift_card"),
        business_id=BIZ,
        code=code,
        initial_cents=5000,
        status="active",
        payment_id=payment.id,
    )
    db.add(card)
    await db.flush()
    await ledger.post_payment(db, payment)
    await ledger.post_redemption(db, card, 2000)
    return card, await _intent(db, payment.id)


async def _desk_sale(api: httpx.AsyncClient) -> str:
    line = {"description": "Brush", "unit_amount_cents": 2900, "tax_class": "standard"}
    created = await api.post("/v1/orders", json={"lines": [line]})
    assert created.status_code == 201, created.text
    return str(created.json()["id"])


async def test_a_disputed_gift_card_is_on_hold_until_the_dispute_is_won(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    card, pi = await _held_card(db, "DISPUTE-HOLD-01")
    code = card.code
    redeem = {"code": code, "amount_cents": 1000}
    held = {"error": "gift_card_unusable", "status": {"status": "disputed"}}

    async def refusals() -> list[dict[str, object]]:
        used = await as_owner.post("/v1/gift-cards/redeem", json=redeem, headers=retry_key())
        sale = await _desk_sale(as_owner)
        paid = await as_owner.post(
            f"/v1/orders/{sale}/gift-card", json={"code": code}, headers=retry_key()
        )
        return [
            {"error": r.json().get("error"), "status": r.json().get("detail")}
            for r in (used, paid)
            if r.status_code == 409
        ]

    asked = _at_stripe(
        gateway, _dispute("evt_hold_inq", pi, "warning_needs_response", 5000, "created")
    )
    assert (await api.post("/webhooks/stripe", content=asked, headers=GOOD)).status_code == 200
    # an inquiry moves no money, so the card still pays
    used = await as_owner.post("/v1/gift-cards/redeem", json=redeem, headers=retry_key())
    assert used.status_code == 200, used.text
    for event, status in (("evt_hold_open", "needs_response"), ("evt_hold_rev", "under_review")):
        moved = _dispute(
            event,
            pi,
            status,
            5000,
            "created" if status == "needs_response" else "updated",
            dispute="du_hold_gc",
        )
        assert (await api.post("/webhooks/stripe", content=moved, headers=GOOD)).status_code == 200
        assert await refusals() == [held, held]
    await db.refresh(card)
    assert await ledger.gift_card_balance(db, card) == 2000
    won = _dispute("evt_hold_won", pi, "won", 5000, dispute="du_hold_gc")
    assert (await api.post("/webhooks/stripe", content=won, headers=GOOD)).status_code == 200
    again = await as_owner.post("/v1/gift-cards/redeem", json=redeem, headers=retry_key())
    assert again.status_code == 200, again.text
    await db.refresh(card)
    assert await ledger.gift_card_balance(db, card) == 1000


async def _held_package(db: AsyncSession) -> tuple[Package, str]:
    """A five-visit package bought by card, and its purchase's payment intent."""
    await enable_payments(db)
    payment = await _purchase(db, 20000)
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
    return package, await _intent(db, payment.id)


async def _started_visit(db: AsyncSession, client: str | None) -> Booking:
    start = clock.now() - timedelta(minutes=10)
    slot = Slot(
        id=new_id("slot"),
        business_id=BIZ,
        item_id="it_bath",
        staff_id="st_owner",
        starts_at=start,
        ends_at=start + timedelta(hours=1),
        capacity=1,
        status="scheduled",
    )
    db.add(slot)
    await db.flush()
    booking = Booking(
        id=new_id("booking"),
        business_id=BIZ,
        slot_id=slot.id,
        starts_at=start,
        staff_id="st_owner",
        client_id=client,
        status="confirmed",
        source="manual",
    )
    db.add(booking)
    await db.flush()
    return booking


async def test_a_disputed_package_is_on_hold_for_use_and_cover_until_the_dispute_is_won(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession
) -> None:
    package, pi = await _held_package(db)
    booking = await _started_visit(db, package.client_id)
    visit = {"booking_id": booking.id}
    consume = f"/v1/packages/{package.id}/consume"
    cover = f"/v1/packages/{package.id}/cover"
    opened = _dispute("evt_hold_pkg", pi, "needs_response", 20000, "created")
    assert (await api.post("/webhooks/stripe", content=opened, headers=GOOD)).status_code == 200
    used = await as_owner.post(consume, headers=retry_key())
    covered = await as_owner.post(cover, json=visit, headers=retry_key())
    assert [(r.status_code, r.json()["error"]) for r in (used, covered)] == [
        (409, "package_disputed"),
        (409, "package_disputed"),
    ]
    await db.refresh(package)
    assert await ledger.sessions_used(db, package) == 0
    row = await db.get(Booking, visit["booking_id"], populate_existing=True)
    assert row is not None and (row.status, row.package_id) == ("confirmed", None)
    won = _dispute("evt_hold_pkg_won", pi, "won", 20000, dispute="du_evt_hold_pkg")
    assert (await api.post("/webhooks/stripe", content=won, headers=GOOD)).status_code == 200
    covered = await as_owner.post(cover, json=visit, headers=retry_key())
    assert covered.status_code == 200, covered.text
    assert covered.json()["sessions_used"] == 1


EVIDENCE = {"body": "The client booked and attended a 60-minute massage on the date charged."}


async def _open_case(
    db: AsyncSession,
    status: DisputeStatus | None = "needs_response",
    due_in: timedelta | None = timedelta(days=5),
) -> Payment:
    """A card payment whose dispute (or, with no status, inquiry) waits on the business."""
    await enable_payments(db)
    payment = await _purchase(db, 4500)
    payment.dispute_status = status
    payment.dispute_respond_by = None if due_in is None else clock.now() + due_in
    await db.flush()
    return payment


async def _evidence_audits(db: AsyncSession, payment_id: str) -> int:
    count = await db.scalar(
        select(func.count())
        .select_from(Audit)
        .where(Audit.entity_id == payment_id, Audit.action == "payment.dispute_evidence")
    )
    return count or 0


async def test_evidence_goes_to_the_bank_once_and_the_case_waits_on_the_bank(
    as_owner: httpx.AsyncClient,
    api: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
) -> None:
    payment = await _open_case(db)
    headers = retry_key()
    first = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=headers
    )
    assert first.status_code == 200, first.text
    assert first.json()["dispute_status"] == "under_review"
    again = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=headers
    )
    assert again.json() == first.json()
    [(intent, evidence)] = gateway.evidence.values()
    assert intent == payment.provider_ref
    assert evidence.summary == EVIDENCE["body"]
    assert evidence.customer_name == await db.scalar(
        select(Client.name).where(Client.id == payment.client_id)
    )
    assert await _evidence_audits(db, payment.id) == 1
    answered = _dispute("evt_evidence_review", await _intent(db, payment.id), "under_review", 4500)
    assert (await api.post("/webhooks/stripe", content=answered, headers=GOOD)).status_code == 200
    await db.refresh(payment)
    assert payment.dispute_status == "under_review"


async def test_a_second_submission_is_refused_once_the_bank_has_the_evidence(
    as_owner: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    payment = await _open_case(db)
    url = f"/v1/payments/{payment.id}/dispute-evidence"
    assert (await as_owner.post(url, json=EVIDENCE, headers=retry_key())).status_code == 200
    res = await as_owner.post(url, json=EVIDENCE, headers=retry_key())
    assert res.status_code == 409, res.text
    assert res.json()["error"] == "dispute_closed"
    assert len(gateway.evidence) == 1


async def test_answering_an_inquiry_stops_it_asking_for_a_reply(
    as_owner: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    payment = await _open_case(db, status=None)
    res = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 200, res.text
    assert (res.json()["dispute_status"], res.json()["dispute_respond_by"]) == (None, None)
    assert len(gateway.evidence) == 1


@pytest.mark.parametrize(
    ("status", "due_in", "code"),
    [
        ("won", timedelta(days=5), "dispute_closed"),
        ("lost", timedelta(days=5), "dispute_closed"),
        ("under_review", timedelta(days=5), "dispute_closed"),
        (None, None, "dispute_closed"),
        ("needs_response", -timedelta(minutes=1), "dispute_past_due"),
    ],
)
async def test_evidence_is_refused_for_a_closed_answered_or_overdue_case(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    gateway: FakePaymentGateway,
    status: DisputeStatus | None,
    due_in: timedelta | None,
    code: str,
) -> None:
    payment_id = (await _open_case(db, status=status, due_in=due_in)).id
    res = await as_owner.post(
        f"/v1/payments/{payment_id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 409, res.text
    assert res.json()["error"] == code
    assert gateway.evidence == {}
    assert await _evidence_audits(db, payment_id) == 0


async def test_a_dispute_stripe_already_closed_is_refused_and_left_as_it_was(
    as_owner: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    payment = await _open_case(db)
    assert payment.provider_ref is not None
    gateway.closed_disputes.add(payment.provider_ref)
    payment_id = payment.id
    res = await as_owner.post(
        f"/v1/payments/{payment_id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 409, res.text
    assert res.json()["error"] == "dispute_closed"
    status = await db.scalar(select(Payment.dispute_status).where(Payment.id == payment_id))
    assert status == "needs_response"
    assert await _evidence_audits(db, payment_id) == 0


async def test_only_an_owner_or_admin_submits_evidence(
    as_staff: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    payment = await _open_case(db)
    res = await as_staff.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 403, res.text
    assert gateway.evidence == {}


async def test_evidence_needs_a_session_a_key_and_some_text(
    as_owner: httpx.AsyncClient, unauth: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _open_case(db)
    url = f"/v1/payments/{payment.id}/dispute-evidence"
    assert (await as_owner.post(url, json=EVIDENCE)).status_code == 422
    blank = await as_owner.post(url, json={"body": "   "}, headers=retry_key())
    assert blank.status_code == 422
    too_long = await as_owner.post(url, json={"body": "x" * 20001}, headers=retry_key())
    assert too_long.status_code == 422
    as_owner.headers.pop("X-Session-Token")
    assert (await unauth.post(url, json=EVIDENCE, headers=retry_key())).status_code == 401


async def test_another_business_dispute_is_not_found(
    as_owner: httpx.AsyncClient, db: AsyncSession, factory: Factory, gateway: FakePaymentGateway
) -> None:
    payment = await _open_case(db)
    elsewhere = await factory.business(name="Elsewhere")
    await db.execute(
        update(Payment).where(Payment.id == payment.id).values(business_id=elsewhere.id)
    )
    res = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 404, res.text
    assert gateway.evidence == {}


async def test_submitting_evidence_expires_the_playbook_draft_but_not_the_one_it_runs(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    payment = await _open_case(db)

    async def drafted() -> str:
        proposal = Proposal(
            id=new_id("proposal"),
            business_id=BIZ,
            subject_type="payment",
            subject_id=payment.id,
            status="open",
            steps=[{"route": f"POST /v1/payments/{payment.id}/dispute-evidence", "body": EVIDENCE}],
        )
        db.add(proposal)
        await db.flush()
        return proposal.id

    async def kept(proposal_id: str) -> bool:
        found = await db.scalar(select(Proposal.id).where(Proposal.id == proposal_id))
        return found is not None

    running = await drafted()
    res = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence",
        json=EVIDENCE,
        headers={"Idempotency-Key": f"{running}:0"},
    )
    assert res.status_code == 200, res.text
    assert await kept(running)
    await db.delete(await db.get(Proposal, running))
    payment.dispute_status = "needs_response"
    await db.flush()
    by_hand = await drafted()
    res = await as_owner.post(
        f"/v1/payments/{payment.id}/dispute-evidence", json=EVIDENCE, headers=retry_key()
    )
    assert res.status_code == 200, res.text
    assert not await kept(by_hand)
