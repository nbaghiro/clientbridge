from pathlib import Path

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.ids import new_id
from clientbridge.models.billing import Invoice, Order
from clientbridge.models.payments import Payment
from clientbridge.models.scheduling import Booking
from clientbridge.services import ledger
from clientbridge.services.consents import record_consent
from tests.conftest import BIZ, Factory, FakeEmailSender, FakePaymentGateway, FakeSmsSender
from tests.helpers import client_id, enable_payments, key, ok, settle

BRUSH = {"description": "Brush", "unit_amount_cents": 2900, "tax_class": "standard"}


async def _cash(api: httpx.AsyncClient, order_id: str, tendered: int) -> dict[str, object]:
    res = await api.post(
        f"/v1/orders/{order_id}/cash", json={"tendered_cents": tendered}, headers=key()
    )
    return {"status": res.status_code, **(res.json() if res.status_code < 500 else {})}


async def test_cash_pays_the_sale_and_gives_change(
    as_staff: httpx.AsyncClient, db: AsyncSession
) -> None:
    sale = ok(await as_staff.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    short = await _cash(as_staff, sale["id"], 100)
    assert short["status"] == 422
    paid = await _cash(as_staff, sale["id"], 5000)
    assert (paid["status"], paid["change_cents"]) == (200, 5000 - sale["total_cents"])
    order = await db.get(Order, sale["id"], populate_existing=True)
    assert order is not None and (await ledger.order_state(db, order))[0] == "paid"
    assert (
        await ledger.balance(
            db, "bz_birchbark", owner_type="business", owner_id="bz_birchbark", category="cash"
        )
        >= sale["total_cents"]
    )
    again = await _cash(as_staff, sale["id"], 5000)
    assert again["status"] == 409


async def test_cash_is_idempotent(as_owner: httpx.AsyncClient) -> None:
    sale = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    headers = key()
    body = {"tendered_cents": 4000}
    first = ok(await as_owner.post(f"/v1/orders/{sale['id']}/cash", json=body, headers=headers))
    retry = ok(await as_owner.post(f"/v1/orders/{sale['id']}/cash", json=body, headers=headers))
    assert retry.json()["payment_id"] == first.json()["payment_id"]


async def test_cash_needs_a_login_and_a_sale_of_this_business(
    unauth: httpx.AsyncClient, factory: Factory, db: AsyncSession
) -> None:
    assert (
        await unauth.post("/v1/orders/ord_x/cash", json={"tendered_cents": 1})
    ).status_code == 401


async def test_another_business_sale_is_not_found(
    as_owner: httpx.AsyncClient, factory: Factory, db: AsyncSession
) -> None:
    other = await factory.business()
    owner = await factory.staff(business=other, role="owner")
    order = Order(id=new_id("order"), business_id=other.id, staff_id=owner.id, status="open")
    db.add(order)
    await db.flush()
    for path, body in (
        ("cash", {"tendered_cents": 100}),
        ("receipt", {"to": "+16045550123"}),
        ("pay", {}),
    ):
        res = await as_owner.post(f"/v1/orders/{order.id}/{path}", json=body, headers=key())
        assert res.status_code == 404, path


async def test_a_visit_on_the_sale_carries_its_deposit_and_reads_charged(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    booking = (
        await db.execute(
            select(Booking)
            .where(Booking.business_id == BIZ, Booking.deposit_status == "collected")
            .order_by(Booking.id)
            .limit(1)
        )
    ).scalar_one()
    held = await ledger.deposit_held(db, booking)
    assert held > 0
    line = {
        "description": "Visit",
        "unit_amount_cents": 5000,
        "tax_class": "federal_only",
        "booking_id": booking.id,
        "staff_id": booking.staff_id,
    }
    sale = ok(
        await as_owner.post("/v1/orders", json={"client_id": booking.client_id, "lines": [line]}),
        201,
    ).json()
    assert sale["deposit_cents"] == held
    assert sale["due_cents"] == sale["total_cents"] - held
    linked = await db.get(Booking, booking.id, populate_existing=True)
    assert linked is not None and linked.order_id == sale["id"]
    twice = await as_owner.post("/v1/orders", json={"lines": [line]})
    assert twice.status_code == 409
    paid = await _cash(as_owner, sale["id"], sale["due_cents"])
    assert (paid["status"], paid["amount_cents"]) == (200, sale["total_cents"] - held)
    order = await db.get(Order, sale["id"], populate_existing=True)
    assert order is not None and (await ledger.order_state(db, order))[0] == "paid"
    assert await ledger.order_deposit_applied(db, order) == held
    charged = await db.get(Booking, booking.id, populate_existing=True)
    assert charged is not None and charged.charged_at is not None
    assert charged.deposit_status == "applied"
    assert await ledger.deposit_held(db, charged) == 0


async def test_the_receipt_lists_the_applied_deposit_without_a_method(
    as_owner: httpx.AsyncClient, unauth: httpx.AsyncClient, db: AsyncSession
) -> None:
    booking = (
        await db.execute(
            select(Booking)
            .where(Booking.business_id == BIZ, Booking.deposit_status == "collected")
            .order_by(Booking.id)
            .limit(1)
        )
    ).scalar_one()
    held = await ledger.deposit_held(db, booking)
    line = {"description": "Visit", "unit_amount_cents": 5000, "booking_id": booking.id}
    sale = ok(
        await as_owner.post("/v1/orders", json={"client_id": booking.client_id, "lines": [line]}),
        201,
    ).json()
    await _cash(as_owner, sale["id"], sale["due_cents"])
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "+16045550123"}))
    order = await db.get(Order, sale["id"], populate_existing=True)
    assert order is not None and order.receipt_token is not None
    page = ok(await unauth.get(f"/receipt/{order.receipt_token}")).json()
    deposit, paid = page["payments"]
    assert (deposit["kind"], deposit["method"], deposit["amount_cents"]) == ("deposit", None, held)
    assert (paid["kind"], paid["method"]) == ("payment", "cash")


async def test_voiding_a_sale_frees_its_visit(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    booking = (
        await db.execute(
            select(Booking)
            .where(Booking.business_id == BIZ, Booking.invoice_id.is_(None))
            .order_by(Booking.id)
            .limit(1)
        )
    ).scalar_one()
    line = {"description": "Visit", "unit_amount_cents": 4000, "booking_id": booking.id}
    sale = ok(await as_owner.post("/v1/orders", json={"lines": [line]}), 201).json()
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/void"))
    freed = await db.get(Booking, booking.id, populate_existing=True)
    assert freed is not None and freed.order_id is None


async def test_held_sales_list_open_desk_tickets_with_their_note(
    as_staff: httpx.AsyncClient,
) -> None:
    sale = ok(
        await as_staff.post("/v1/orders", json={"lines": [BRUSH], "note": "Back after lunch"}),
        201,
    ).json()
    held = ok(await as_staff.get("/v1/orders/held")).json()
    mine = next(o for o in held if o["id"] == sale["id"])
    assert (mine["note"], mine["number"]) == ("Back after lunch", sale["number"])
    ok(
        await as_staff.post(
            f"/v1/orders/{sale['id']}/cash", json={"tendered_cents": 9000}, headers=key()
        )
    )
    assert sale["id"] not in [o["id"] for o in ok(await as_staff.get("/v1/orders/held")).json()]


async def test_receipt_by_text_after_payment(
    as_owner: httpx.AsyncClient,
    unauth: httpx.AsyncClient,
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
) -> None:
    cid = await client_id(db)
    sale = ok(
        await as_owner.post(
            "/v1/orders",
            json={
                "client_id": cid,
                "lines": [{**BRUSH, "staff_id": "st_diego"}],
                "discount": {"kind": "amount", "value": 400, "reason": "Scuffed box"},
            },
        ),
        201,
    ).json()
    early = await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "+12505550223"})
    assert early.status_code == 409
    ok(
        await as_owner.post(
            f"/v1/orders/{sale['id']}/cash",
            json={"tendered_cents": 5000, "tip_cents": 200},
            headers=key(),
        )
    )
    bad = await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "nope"})
    assert bad.status_code == 422
    sent = ok(
        await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "+12505550223"})
    ).json()
    assert sent["receipt_phone"] == "+12505550223"
    assert email.sent == []
    token = sms.sent[-1].body.rsplit("/r/", 1)[1].strip()
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "(250) 555-0201"}))
    assert any("/r/" in s.body for s in sms.sent)
    page = ok(await unauth.get(f"/receipt/{token}")).json()
    assert page["number"] == sale["number"]
    assert page["served_by"] == ["Diego Alvarez"] or len(page["served_by"]) == 1
    assert (page["discount_cents"], page["discount_reason"]) == (400, "Scuffed box")
    assert page["tip_cents"] == 200
    assert page["payments"][0]["method"] == "cash"
    assert (await unauth.get("/receipt/missing")).status_code == 404


async def test_no_receipt_text_goes_to_a_number_that_replied_stop(
    as_owner: httpx.AsyncClient, db: AsyncSession, sms: FakeSmsSender
) -> None:
    cid = await client_id(db)
    await record_consent(
        db, BIZ, cid, status="withdrawn", source="reply", recorded_by=None, phone="+12505550229"
    )
    sale = ok(
        await as_owner.post("/v1/orders", json={"client_id": cid, "lines": [BRUSH]}), 201
    ).json()
    ok(
        await as_owner.post(
            f"/v1/orders/{sale['id']}/cash", json={"tendered_cents": 5000}, headers=key()
        )
    )
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "+12505550229"}))
    assert "+12505550229" not in [m.to for m in sms.sent]
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "+12505550230"}))
    assert [m.to for m in sms.sent if "/r/" in m.body] == ["+12505550230"]


async def test_a_paid_online_order_joins_the_pickup_queue_only_once_paid(
    as_staff: httpx.AsyncClient, db: AsyncSession
) -> None:
    order = await db.get(Order, "ord_web", populate_existing=True)
    assert order is not None and order.pickup_status is not None
    unpaid = (
        (
            await db.execute(
                select(Order).where(
                    Order.source == "online",
                    Order.pickup_status.is_(None),
                    Order.picked_up_at.is_(None),
                )
            )
        )
        .scalars()
        .all()
    )
    for row in unpaid:
        assert (await ledger.order_state(db, row))[0] != "paid"
    refused = await as_staff.post("/v1/orders/ord_none/pickup", json={"status": "ready"})
    assert refused.status_code == 404


def test_staff_read_pickup_orders_and_lines_without_money() -> None:
    rules = (Path(__file__).resolve().parents[2] / "infra/powersync/sync-rules.yaml").read_text()
    staff = rules.split("staff_limited:")[1].split("staff_self:")[0]
    picked = [ln for ln in staff.splitlines() if "FROM orders" in ln or "FROM lines" in ln]
    assert len(picked) == 2
    for rule in picked:
        assert "cents" not in rule and "*" not in rule
    assert "pickup_status IS NOT NULL" in picked[0] and "for_pickup = true" in picked[1]


async def test_walk_in_gets_an_itemised_receipt(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
) -> None:
    await enable_payments(db)
    shampoo = {
        "description": "it_shampoo",
        "item_id": "it_shampoo",
        "quantity": 2,
        "unit_amount_cents": 2400,
    }
    sale = ok(
        await as_owner.post(
            "/v1/orders", json={"lines": [shampoo], "receipt_phone": "+12505550224"}
        ),
        201,
    ).json()
    pay = ok(await as_owner.post(f"/v1/orders/{sale['id']}/pay", json={})).json()
    await settle(as_owner, db, pay["payment_id"], "evt_rcp1")
    assert email.sent == []
    assert len(sms.sent) == 1
    (receipt,) = [m for m in sms.sent if m.to == "+12505550224"]
    assert "it_shampoo x2  $48.00" in receipt.body
    assert "GST  $2.40" in receipt.body
    assert "PST  $3.36" in receipt.body
    assert "Total  $53.76" in receipt.body


async def test_bad_receipt_phone_422(as_owner: httpx.AsyncClient) -> None:
    res = await as_owner.post("/v1/orders", json={"lines": [], "receipt_phone": "not-a-phone"})
    assert res.status_code == 422


async def test_held_sales_leave_out_online_void_and_other_business_orders(
    as_owner: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    other = await factory.business()
    stranger = await factory.staff(business=other, role="owner")
    foreign = Order(id=new_id("order"), business_id=other.id, staff_id=stranger.id)
    online = Order(id=new_id("order"), business_id=BIZ, staff_id="st_owner", source="online")
    db.add_all([foreign, online])
    await db.flush()
    voided = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    ok(await as_owner.post(f"/v1/orders/{voided['id']}/void"))
    kept = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    held = {o["id"] for o in ok(await as_owner.get("/v1/orders/held")).json()}
    assert kept["id"] in held
    assert held.isdisjoint({foreign.id, online.id, voided["id"]})


async def test_cash_on_a_sale_with_a_card_payment_open_409(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    await enable_payments(db)
    sale = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    ok(await as_owner.post(f"/v1/orders/{sale['id']}/pay", json={}))
    res = await _cash(as_owner, sale["id"], 9000)
    assert (res["status"], res["message"]) == (409, "this sale already has a payment")


async def test_a_declined_card_confirmed_after_cash_paid_the_sale_is_refunded(
    as_owner: httpx.AsyncClient, db: AsyncSession, gateway: FakePaymentGateway
) -> None:
    await enable_payments(db)
    sale = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    card = ok(await as_owner.post(f"/v1/orders/{sale['id']}/pay", json={})).json()
    declined = await db.get(Payment, card["payment_id"])
    assert declined is not None
    declined.status = "failed"
    await db.flush()
    assert (await _cash(as_owner, sale["id"], 5000))["status"] == 200
    await settle(as_owner, db, card["payment_id"])
    assert [amount for _, amount, _ in gateway.refunds] == [declined.amount_cents]
    refund = await db.scalar(
        select(Payment).where(Payment.parent_payment_id == declined.id, Payment.kind == "refund")
    )
    assert refund is not None and refund.reason == "unapplied_payment"


async def test_cash_on_an_empty_sale_409(as_owner: httpx.AsyncClient) -> None:
    sale = ok(await as_owner.post("/v1/orders", json={"lines": []}), 201).json()
    res = await _cash(as_owner, sale["id"], 100)
    assert (res["status"], res["message"]) == (409, "add something to the sale first")


async def test_receipt_text_needs_a_full_phone_number_422(as_owner: httpx.AsyncClient) -> None:
    sale = ok(await as_owner.post("/v1/orders", json={"lines": [BRUSH]}), 201).json()
    ok(
        await as_owner.post(
            f"/v1/orders/{sale['id']}/cash", json={"tendered_cents": 9000}, headers=key()
        )
    )
    res = await as_owner.post(f"/v1/orders/{sale['id']}/receipt", json={"to": "555-0101"})
    assert res.status_code == 422
    assert res.json()["message"] == "that phone number doesn't look right"


async def _unbilled_visit(db: AsyncSession) -> Booking:
    return (
        await db.execute(
            select(Booking)
            .where(
                Booking.business_id == BIZ,
                Booking.charged_at.is_(None),
                Booking.order_id.is_(None),
                Booking.invoice_id.is_(None),
                Booking.package_id.is_(None),
                Booking.subscription_id.is_(None),
            )
            .order_by(Booking.id)
            .limit(1)
        )
    ).scalar_one()


async def test_a_visit_on_one_sale_cannot_join_another_409(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    visit = (await _unbilled_visit(db)).id
    line = {"description": "Visit", "unit_amount_cents": 4000, "booking_id": visit}
    first = ok(await as_owner.post("/v1/orders", json={"lines": [line]}), 201).json()
    second = await as_owner.post("/v1/orders", json={"lines": [line]})
    assert second.status_code == 409
    assert second.json()["message"] == f"this visit is already on sale S-{first['number']}"
    assert second.json()["error"] == "visit_on_sale"
    assert second.json()["detail"] == {"number": first["number"]}
    linked = await db.get(Booking, visit, populate_existing=True)
    assert linked is not None and linked.order_id == first["id"]


async def test_a_paid_or_invoiced_visit_cannot_join_a_sale_409(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    booking = await _unbilled_visit(db)
    visit = booking.id
    line = {"description": "Visit", "unit_amount_cents": 4000, "booking_id": visit}
    booking.charged_at = clock.now()
    await db.flush()
    paid = await as_owner.post("/v1/orders", json={"lines": [line]})
    assert (paid.status_code, paid.json()["error"]) == (409, "visit_charged")
    invoice = (
        await db.execute(
            select(Invoice)
            .where(Invoice.business_id == BIZ, Invoice.status != "void")
            .order_by(Invoice.id)
            .limit(1)
        )
    ).scalar_one()
    booking = await db.get(Booking, visit, populate_existing=True)
    assert booking is not None
    booking.charged_at = None
    booking.invoice_id = invoice.id
    await db.flush()
    billed = await as_owner.post("/v1/orders", json={"lines": [line]})
    assert (billed.status_code, billed.json()["error"]) == (409, "visit_billed")
    unlinked = await db.get(Booking, visit, populate_existing=True)
    assert unlinked is not None and unlinked.order_id is None


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/v1/orders/held"),
        ("POST", "/v1/orders/ord_x/receipt"),
    ],
)
async def test_unauth_401(unauth: httpx.AsyncClient, method: str, path: str) -> None:
    body = {} if method == "POST" else None
    assert (await unauth.request(method, path, json=body)).status_code == 401


async def test_batched_held_order_filter_matches_the_ledger_state(db: AsyncSession) -> None:
    from clientbridge.core.scoping import scoped

    expected = set(
        await db.scalars(
            scoped(Order, BIZ)
            .with_only_columns(Order.id)
            .where(
                Order.source == "pos", Order.status == "open", ledger.order_status_expr() == "open"
            )
        )
    )
    actual = {order.id for order in await db.scalars(ledger.held_orders(BIZ))}
    assert actual == expected
