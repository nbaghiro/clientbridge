import secrets
from datetime import datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.command import Command, run_command
from clientbridge.core.deps import Principal, assert_role
from clientbridge.core.errors import AppError, Conflict, NotFound, Unprocessable
from clientbridge.core.ids import new_id
from clientbridge.core.phones import e164
from clientbridge.core.scoping import scoped
from clientbridge.integrations.stripe import PaymentGateway
from clientbridge.models.billing import Invoice, Line, Order
from clientbridge.models.business import Business, Staff
from clientbridge.models.catalog import GiftCard, Item
from clientbridge.models.clients import Client
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Audit
from clientbridge.models.scheduling import Addon, Booking
from clientbridge.schemas.orders import (
    CheckoutOut,
    ConnectionTokenOut,
    OrderCashIn,
    OrderCashOut,
    OrderCheckoutIn,
    OrderCreate,
    OrderGiftCardIn,
    OrderOut,
    OrderPayIn,
    OrderPickupIn,
    OrderReceiptIn,
    OrderUpdate,
    TipIn,
)
from clientbridge.schemas.public import PublicPickupWindow
from clientbridge.services import ledger
from clientbridge.services.billing import reprice_ticket, retotal
from clientbridge.services.bookings import load_availability, windows_on
from clientbridge.services.business import (
    business_tz,
    businesses_at_hour,
    merchant_account,
    postal_address,
)
from clientbridge.services.clients import assert_client_active
from clientbridge.services.deliveries import delivery_key
from clientbridge.services.entitlements import assert_gift_card_undisputed, gift_card_disputed
from clientbridge.services.inventory import assert_parent_stock
from clientbridge.services.lines import (
    discount_of,
    discount_total,
    fetch_lines,
    line_out,
    price_lines,
    replace_lines,
    set_discount,
)
from clientbridge.services.notifications import Notifier, queued_notifier
from clientbridge.services.payments import (
    TipTerms,
    cancel_order_intents,
    has_pending_order_refund,
    open_order_card_payment,
    open_terminal_payment,
    resolve_saved_method_ref,
    resolve_tip,
    sync_order,
)

_PICKUP_STEPS = {"unfulfilled": 0, "preparing": 1, "ready": 2, "picked_up": 3}
# a wrong PIN locks the desk out for a while, so four digits can't be guessed in a minute


class OrderService:
    def __init__(self, db: AsyncSession, principal: Principal, gateway: PaymentGateway) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id
        self.gateway = gateway

    async def create_order(self, data: OrderCreate, idempotency_key: str | None = None) -> OrderOut:
        # POS is staff-operated front-desk work — any authenticated principal may ring a sale.
        client = None if data.client_id is None else await self._client(data.client_id)

        async def run(cmd: Command) -> OrderOut:
            if client is not None:
                await assert_client_active(self.db, client)
            order = Order(
                id=new_id("order"),
                business_id=self.biz,
                client_id=data.client_id,
                staff_id=self.principal.staff_id,
                number=await next_order_number(self.db, self.biz),
                status="open",
                receipt_phone=data.receipt_phone,
                receipt_token=secrets.token_urlsafe(16),
                note=data.note,
            )
            set_discount(order, data.discount)
            self.db.add(order)
            await self.db.flush()
            lines = await replace_lines(self.db, self.biz, "order", order.id, data.lines, order)
            await self._settle_terms(order, lines)
            cmd.record("order.create", entity_type="order", entity_id=order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db,
            self.principal,
            action="order.create",
            run=run,
            response_model=OrderOut,
            idempotency_key=idempotency_key,
            request=data,
        )

    async def update_order(self, order_id: str, data: OrderUpdate) -> OrderOut:
        order = await self._order(order_id)
        if await _status(self.db, order) != "open":
            raise Conflict("only an open order can be edited")
        if await self._has_active_payment(order_id):
            raise Conflict("can't edit an order after checkout has started")
        client = None if data.client_id is None else await self._client(data.client_id)

        async def run(cmd: Command) -> OrderOut:
            if client is not None and client.id != order.client_id:
                await assert_client_active(self.db, client)
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            if await self._has_active_payment(order_id):
                raise Conflict("can't edit an order after checkout has started")
            if data.lines is not None or "discount" in data.model_fields_set:
                await ledger.reverse_order_redemptions(self.db, order)
            if "discount" in data.model_fields_set:
                set_discount(order, data.discount)
            for key in ("client_id", "receipt_phone", "note"):
                if key in data.model_fields_set:
                    setattr(order, key, getattr(data, key))
            if data.lines is not None:
                lines = await replace_lines(self.db, self.biz, "order", order.id, data.lines, order)
            else:
                lines = await fetch_lines(self.db, self.biz, "order", order.id)
                price_lines(lines, order)
            await self._settle_terms(order, lines)
            cmd.record("order.update", entity_type="order", entity_id=order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db, self.principal, action="order.update", run=run, response_model=OrderOut
        )

    async def void_order(self, order_id: str) -> OrderOut:
        self._assert_admin()
        order = await self._order(order_id)

        async def run(cmd: Command) -> OrderOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            status = await _status(self.db, order)
            # a sale gift cards paid in full has no payment to refund, so voiding returns it
            if status != "open" and not (status == "paid" and order.source == "pos"):
                raise Conflict(f"a {status} order can't be voided")
            business = await self.db.get(Business, self.biz)
            if status == "open" and business is not None and business.stripe_account_id:
                await cancel_order_intents(self.db, self.gateway, business.stripe_account_id, order)
            if await self._has_active_payment(order.id):
                raise Conflict("can't void an order after checkout has started")
            order.status = "void"
            await ledger.reverse_order_redemptions(self.db, order)
            await self.db.flush()
            if status == "paid":
                # while the visits are still on the sale, so they stop reading as paid
                await sync_order(self.db, order.id)
            await self._link_visits(order, [])
            await self.db.flush()
            cmd.record("order.void", entity_type="order", entity_id=order.id)
            lines = await fetch_lines(self.db, self.biz, "order", order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db, self.principal, action="order.void", run=run, response_model=OrderOut
        )

    async def checkout(
        self, order_id: str, data: OrderCheckoutIn | None, idempotency_key: str | None
    ) -> CheckoutOut:
        """Open a Tap to Pay (Terminal) charge for what is due, plus any tip."""
        order, _ = await self._chargeable(order_id)
        account_id = await self._account()
        tip = await self._tip(order, data)

        async def run(cmd: Command) -> CheckoutOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            await reprice_ticket(self.db, self.biz, order_id, self.principal.user_id)
            _, due = await self._chargeable(order_id)
            payment, client_secret = await open_terminal_payment(
                self.db,
                self.gateway,
                account_id=account_id,
                business_id=self.biz,
                order=order,
                amount=due + tip.cents,
                idempotency_key=idempotency_key,
                tip=tip,
                due=due,
            )
            cmd.record("order.checkout", entity_type="order", entity_id=order.id)
            return CheckoutOut(
                order_id=order.id, client_secret=client_secret, payment_id=payment.id
            )

        return await run_command(
            self.db,
            self.principal,
            action="order.checkout",
            run=run,
            response_model=CheckoutOut,
            idempotency_key=idempotency_key,
            request={"order_id": order_id, "data": data},
        )

    async def cancel_checkout(self, order_id: str) -> OrderOut:
        """Cancel a sale's unfinished card or Tap to Pay checkout so it can change or take cash."""
        order = await self._order(order_id)

        async def run(cmd: Command) -> OrderOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            status = await _status(self.db, order)
            if status == "paid":
                raise Conflict("the sale is already paid", code="checkout_paid")
            if status != "open":
                raise Conflict(f"a {status} order has no checkout to cancel")
            business = await self.db.get(Business, self.biz)
            if business is not None and business.stripe_account_id is not None:
                await cancel_order_intents(self.db, self.gateway, business.stripe_account_id, order)
            cmd.record("order.checkout_cancel", entity_type="order", entity_id=order.id)
            lines = await fetch_lines(self.db, self.biz, "order", order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db,
            self.principal,
            action="order.checkout_cancel",
            run=run,
            response_model=OrderOut,
        )

    async def pay_by_card(
        self, order_id: str, data: OrderPayIn, idempotency_key: str | None
    ) -> CheckoutOut:
        """Pay an open sale by saved card, or by a new card on the card form."""
        order, _ = await self._chargeable(order_id)
        account_id = await self._account()
        client = await self._client(order.client_id) if order.client_id else None
        if data.payment_method_id is not None and client is None:
            raise Unprocessable("a walk-in sale is paid with a new card")
        method = (
            await resolve_saved_method_ref(self.db, self.biz, data.payment_method_id, client.id)
            if client is not None
            else None
        )
        tip = await self._tip(order, data)

        async def run(cmd: Command) -> CheckoutOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            await reprice_ticket(self.db, self.biz, order_id, self.principal.user_id)
            _, due = await self._chargeable(order_id)
            payment, client_secret = await open_order_card_payment(
                self.db,
                self.gateway,
                account_id=account_id,
                business_id=self.biz,
                order=order,
                client=client,
                amount=due + tip.cents,
                payment_method=method,
                idempotency_key=idempotency_key,
                tip=tip,
                due=due,
                card_only=True,  # staff type the card at the desk
            )
            cmd.record("order.pay", entity_type="order", entity_id=order.id)
            return CheckoutOut(
                order_id=order.id, client_secret=client_secret, payment_id=payment.id
            )

        return await run_command(
            self.db,
            self.principal,
            action="order.pay",
            run=run,
            response_model=CheckoutOut,
            idempotency_key=idempotency_key,
            request={"order_id": order_id, "data": data},
        )

    async def pay_cash(
        self, order_id: str, data: OrderCashIn, idempotency_key: str | None
    ) -> OrderCashOut:
        """Take cash for what is due plus any tip; the change is what is handed back."""
        await self._order(order_id)

        async def run(cmd: Command) -> OrderCashOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            await reprice_ticket(self.db, self.biz, order_id, self.principal.user_id)
            order, due = await self._chargeable(order_id)
            if await self._has_active_payment(order.id):
                raise Conflict("this sale already has a payment")
            await assert_parent_stock(self.db, self.biz, "order", order.id)
            tip = await self._tip(order, data)
            amount = due + tip.cents
            if data.tendered_cents < amount:
                raise Unprocessable("the cash handed over doesn't cover the sale")
            payment = Payment(
                id=new_id("payment"),
                business_id=self.biz,
                client_id=order.client_id,
                kind="payment",
                order_id=order.id,
                amount_cents=amount,
                currency=order.currency,
                method="cash",
                provider="manual",
                tendered_cents=data.tendered_cents,
                tip_cents=tip.cents,
                tip_split=tip.stored(),
                status="succeeded",
                paid_at=clock.now(),
            )
            self.db.add(payment)
            await self.db.flush()
            await ledger.post_payment(self.db, payment)
            await sync_order(self.db, order.id)
            cmd.record("order.cash", entity_type="payment", entity_id=payment.id)
            await queued_notifier(
                self.db, self.biz, delivery_key("payment", payment.id)
            ).on_payment_succeeded(self.db, payment.id)
            return OrderCashOut(
                payment_id=payment.id,
                amount_cents=amount,
                tip_cents=tip.cents,
                change_cents=data.tendered_cents - amount,
            )

        return await run_command(
            self.db,
            self.principal,
            action="order.cash",
            run=run,
            response_model=OrderCashOut,
            idempotency_key=idempotency_key,
            request={"order_id": order_id, "data": data},
        )

    async def apply_gift_card(
        self, order_id: str, data: OrderGiftCardIn, idempotency_key: str | None
    ) -> OrderOut:
        """Redeem a gift card against what an open sale still owes, up to its balance."""
        await self._order(order_id)

        async def run(cmd: Command) -> OrderOut:
            await self.db.execute(select(Order.id).where(Order.id == order_id).with_for_update())
            await reprice_ticket(self.db, self.biz, order_id, self.principal.user_id)
            order, due = await self._chargeable(order_id)
            if await self._has_active_payment(order.id):
                raise Conflict("this sale already has a payment")
            disputed = await gift_card_disputed(self.db, self.biz, data.code)
            card = (
                await self.db.execute(
                    scoped(GiftCard, self.biz)
                    .where(GiftCard.code == data.code.strip().upper())
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if card is None:
                raise NotFound("gift card not found", code="gift_card_not_found")
            balance = await ledger.gift_card_balance(self.db, card)
            ledger.assert_gift_card_usable(card, balance)
            assert_gift_card_undisputed(disputed)
            amount = min(balance, due)
            if amount <= 0:
                raise Conflict("nothing is left to pay on this sale")
            await assert_parent_stock(self.db, self.biz, "order", order.id)
            await ledger.post_redemption(self.db, card, amount, source=("order", order.id))
            await sync_order(self.db, order.id)
            cmd.record("order.gift_card", entity_type="order", entity_id=order.id)
            lines = await fetch_lines(self.db, self.biz, "order", order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db,
            self.principal,
            action="order.gift_card",
            run=run,
            response_model=OrderOut,
            idempotency_key=idempotency_key,
            request={"order_id": order_id, "data": data},
        )

    async def held(self) -> list[OrderOut]:
        """Desk sales parked before payment, oldest first; staff read them here, not from sync."""
        rows = await self.db.execute(ledger.held_orders(self.biz))
        return [
            await order_out(self.db, order, await fetch_lines(self.db, self.biz, "order", order.id))
            for order in rows.scalars().all()
        ]

    async def send_receipt(self, order_id: str, data: OrderReceiptIn) -> OrderOut:
        """Text a paid sale's receipt to the given number, queued for the router to send."""
        order = await self._order(order_id)
        if await _status(self.db, order) not in ("paid", "refunded"):
            raise Conflict("a receipt is sent once the sale is paid")
        to = e164(data.to)
        if to is None:
            raise Unprocessable("that phone number doesn't look right")

        async def run(cmd: Command) -> OrderOut:
            order.receipt_phone = to
            order.receipt_sent_at = clock.now()
            order.receipt_token = order.receipt_token or secrets.token_urlsafe(16)
            await self.db.flush()
            cmd.record("order.receipt", entity_type="order", entity_id=order.id)
            await queued_notifier(
                self.db, self.biz, delivery_key("order", order.id, each=True)
            ).on_order_receipt(self.db, order.id)
            lines = await fetch_lines(self.db, self.biz, "order", order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db, self.principal, action="order.receipt", run=run, response_model=OrderOut
        )

    async def set_pickup(self, order_id: str, data: OrderPickupIn) -> OrderOut:
        """Move a paid online order along: ready for the client, then picked up."""
        order = await self._order(order_id)
        if order.source != "online" or order.pickup_status is None:
            raise Conflict("only a paid online order is picked up")
        if _PICKUP_STEPS[data.status] <= _PICKUP_STEPS[order.pickup_status]:
            raise Conflict(f"the order is already {order.pickup_status.replace('_', ' ')}")

        async def run(cmd: Command) -> OrderOut:
            await self.db.execute(
                scoped(Order, self.biz)
                .where(Order.id == order.id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if (
                order.pickup_status is None
                or _PICKUP_STEPS[data.status] <= _PICKUP_STEPS[order.pickup_status]
            ):
                raise Conflict("the order is no longer eligible for this pickup step")
            if await has_pending_order_refund(self.db, order):
                raise Conflict("wait for the pending refund before preparing this order")
            now = clock.now()
            order.pickup_status = data.status
            if data.status == "preparing":
                order.preparing_at = now
            elif data.status == "ready":
                order.ready_at = now
            else:
                order.picked_up_at = now
            await self.db.flush()
            cmd.record("order.pickup", entity_type="order", entity_id=order.id)
            if data.status == "ready":
                await queued_notifier(
                    self.db, self.biz, delivery_key("order", order.id, each=True)
                ).on_order_ready(self.db, order.id)
            lines = await fetch_lines(self.db, self.biz, "order", order.id)
            return await order_out(self.db, order, lines)

        return await run_command(
            self.db, self.principal, action="order.pickup", run=run, response_model=OrderOut
        )

    async def _account(self) -> str:
        business = await self.db.get(Business, self.biz)
        if (
            business is None
            or not business.stripe_charges_enabled
            or business.stripe_account_id is None
        ):
            raise Conflict(
                "set up card payments in Setup before taking payment", code="card_payments_off"
            )
        return business.stripe_account_id

    async def connection_token(self) -> ConnectionTokenOut:
        business = (
            await self.db.execute(select(Business).where(Business.id == self.biz).with_for_update())
        ).scalar_one_or_none()
        account_id = merchant_account(business) if business is not None else None
        if business is None or account_id is None:
            raise Conflict("set up card payments in Setup first", code="card_payments_off")
        # The row lock serializes the first Terminal Location mint.
        if business.stripe_terminal_location_id is None:
            business.stripe_terminal_location_id = await self.gateway.create_terminal_location(
                account_id,
                display_name=business.name,
                address=postal_address(business),
            )
            await self.db.commit()
        location_id = business.stripe_terminal_location_id
        secret = await self.gateway.create_connection_token(account_id, location_id=location_id)
        return ConnectionTokenOut(secret=secret, location_id=location_id)

    def _assert_admin(self) -> None:
        assert_role(
            self.principal, "owner", "admin", message="only an owner or admin can void an order"
        )

    async def _chargeable(self, order_id: str) -> tuple[Order, int]:
        order = await self._order(order_id)
        if await _status(self.db, order) != "open":
            raise Conflict("only an open order can be paid")
        lines = await fetch_lines(self.db, self.biz, "order", order.id)
        if not lines:
            raise Conflict("add something to the sale first")
        return order, (await ledger.order_money(self.db, order, "open")).due

    async def _tip(self, order: Order, data: TipIn | None) -> TipTerms:
        if data is None:
            return TipTerms()
        lines = await fetch_lines(self.db, self.biz, "order", order.id)
        return await resolve_tip(
            self.db, self.biz, data.tip_cents, data.tip_split, lines, order.staff_id
        )

    async def _settle_terms(self, order: Order, lines: list[Line]) -> None:
        order.currency = await self._currency(lines)
        await retotal(self.db, self.biz, order, lines)
        await self._link_visits(order, lines)
        await self.db.flush()

    async def _link_visits(self, order: Order, lines: list[Line]) -> None:
        """A visit rung up on this sale points at it, so the desk queue knows it is on a ticket."""
        wanted = {ln.booking_id for ln in lines if ln.booking_id}
        linked = await self.db.execute(
            scoped(Booking, self.biz)
            .where((Booking.order_id == order.id) | Booking.id.in_(wanted))
            .order_by(Booking.id)
            .with_for_update(key_share=True)
            .execution_options(populate_existing=True)
        )
        for booking in linked.scalars().all():
            if booking.id not in wanted:
                booking.order_id = None
                continue
            if booking.package_id is not None or booking.subscription_id is not None:
                raise Conflict(
                    "a package or membership already covered this visit",
                    code="visit_already_covered",
                )
            if booking.charged_at is not None:
                raise Conflict("this visit has already been paid for", code="visit_charged")
            if booking.invoice_id is not None:
                invoice = await self.db.get(Invoice, booking.invoice_id)
                if invoice is not None and invoice.status != "void":
                    raise Conflict(
                        "this visit is already billed on an invoice", code="visit_billed"
                    )
            if booking.order_id not in (None, order.id):
                other = await self.db.get(Order, booking.order_id)
                if other is not None and other.status != "void":
                    raise Conflict(
                        f"this visit is already on sale S-{other.number}",
                        code="visit_on_sale",
                        detail={"number": other.number},
                    )
            if booking.order_id != order.id:
                await self._assert_addons_rung_up(booking, lines)
            booking.order_id = order.id

    async def _assert_addons_rung_up(self, booking: Booking, lines: list[Line]) -> None:
        """A visit joins a sale with all its add-ons, so one added after the desk read it shows."""
        rung: dict[str, float] = {}
        for ln in lines:
            if ln.booking_id == booking.id and ln.item_id is not None:
                rung[ln.item_id] = rung.get(ln.item_id, 0) + ln.quantity
        added: dict[str, int] = {}
        for addon in await self.db.scalars(
            scoped(Addon, self.biz).where(Addon.booking_id == booking.id)
        ):
            added[addon.item_id] = added.get(addon.item_id, 0) + addon.quantity
        if any(rung.get(item, 0) < quantity for item, quantity in added.items()):
            raise Conflict(
                "the visit has add-ons that aren't on this sale", code="visit_addons_changed"
            )

    async def _currency(self, lines: list[Line]) -> str:
        """A sale is in its items' currency (the business's when it has only free-text lines)."""
        ids = {ln.item_id for ln in lines if ln.item_id}
        if not ids:
            return ledger.BUSINESS_CURRENCY
        rows = await self.db.execute(
            scoped(Item, self.biz).with_only_columns(Item.currency).where(Item.id.in_(ids))
        )
        currencies = set(rows.scalars().all())
        if len(currencies) > 1:
            raise Unprocessable("one sale can't mix currencies")
        return ledger.supported(currencies.pop())

    async def _order(self, order_id: str) -> Order:
        row = (
            await self.db.execute(scoped(Order, self.biz).where(Order.id == order_id))
        ).scalar_one_or_none()
        if row is None:
            raise NotFound("order not found")
        return row

    async def _has_active_payment(self, order_id: str) -> bool:
        row = (
            await self.db.execute(
                scoped(Payment, self.biz)
                .with_only_columns(Payment.id)
                .where(Payment.order_id == order_id, Payment.status.notin_(("failed", "canceled")))
                .limit(1)
            )
        ).scalar_one_or_none()
        return row is not None

    async def _client(self, client_id: str) -> Client:
        row = (
            await self.db.execute(
                scoped(Client, self.biz, soft_delete=True)
                .where(Client.id == client_id)
                .with_for_update(read=True, key_share=True)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        if row is None:
            raise NotFound("client not found")
        return row


async def next_order_number(db: AsyncSession, business_id: str) -> int:
    """The next sale number; the business row lock serializes two desks ringing up at once."""
    # no-key: a new client's row already holds a key-share lock, which a full lock would deadlock on
    await db.execute(
        select(Business.id).where(Business.id == business_id).with_for_update(key_share=True)
    )
    sub = scoped(Order, business_id).subquery()
    current = (await db.execute(select(func.max(sub.c.number)))).scalar_one_or_none()
    return (current or 0) + 1


async def _status(db: AsyncSession, order: Order) -> str:
    status, _ = await ledger.order_state(db, order)
    return status


async def order_out(db: AsyncSession, order: Order, lines: list[Line]) -> OrderOut:
    status, paid_at = await ledger.order_state(db, order)
    money = await ledger.order_money(db, order, status)
    return OrderOut(
        id=order.id,
        business_id=order.business_id,
        client_id=order.client_id,
        staff_id=order.staff_id,
        number=order.number,
        status=status,
        currency=order.currency,
        subtotal_cents=order.subtotal_cents,
        tax_total_cents=order.tax_total_cents,
        total_cents=order.total_cents,
        amount_paid_cents=money.paid,
        balance_cents=money.due,
        paid_at=paid_at,
        receipt_phone=order.receipt_phone,
        source=order.source,
        pickup_status=order.pickup_status,
        ready_at=order.ready_at,
        picked_up_at=order.picked_up_at,
        note=order.note,
        discount=discount_of(order),
        discount_cents=discount_total(lines),
        deposit_cents=money.deposit,
        gift_card_cents=money.gift,
        due_cents=money.due,
        tip_cents=money.tip,
        receipt_sent_at=order.receipt_sent_at,
        lines=[line_out(ln) for ln in lines],
    )


_PICKUP_REMINDER_HOUR = 9


async def run_pickup_reminders(db: AsyncSession, notifier: Notifier, now: datetime) -> int:
    """Remind clients of orders ready for a day, at 9 a.m. business time."""
    sent = 0
    for business in await businesses_at_hour(db, now, _PICKUP_REMINDER_HOUR):
        if business.status != "active":
            continue
        reminded = (
            scoped(Audit, business.id)
            .where(Audit.action == "order.pickup_reminder", Audit.entity_id == Order.id)
            .exists()
        )
        orders = (
            (
                await db.execute(
                    scoped(Order, business.id)
                    .where(
                        Order.source == "online",
                        Order.pickup_status == "ready",
                        Order.ready_at <= now - timedelta(days=1),
                        ~reminded,
                    )
                    .with_for_update(skip_locked=True)
                )
            )
            .scalars()
            .all()
        )
        for order in orders:
            await notifier.on_order_reminder(db, order.id)
            db.add(
                Audit(
                    id=new_id("audit"),
                    business_id=business.id,
                    action="order.pickup_reminder",
                    entity_type="order",
                    entity_id=order.id,
                    changes={},
                )
            )
            sent += 1
    await db.commit()
    return sent


def pickup_setting(business: Business, key: str, default: int) -> int:
    value = business.brand.get(key)
    return value if isinstance(value, int) and value >= 0 else default


async def pickup_windows(db: AsyncSession, business: Business) -> list[PublicPickupWindow]:
    tz = await business_tz(db, business.id)
    now = clock.now().astimezone(tz)
    earliest = now + timedelta(minutes=pickup_setting(business, "pickup_prep_minutes", 60))
    staff = (
        (await db.execute(scoped(Staff, business.id).where(Staff.status == "active")))
        .scalars()
        .all()
    )
    availability = await load_availability(
        db,
        business.id,
        [member.id for member in staff],
        now.date(),
        now.date() + timedelta(days=6),
        tz,
        [],
    )
    counts = dict(
        (
            await db.execute(
                scoped(Order, business.id)
                .with_only_columns(Order.pickup_from, func.count())
                .where(
                    Order.source == "online",
                    Order.status != "void",
                    Order.pickup_from >= now,
                    Order.pickup_from < now + timedelta(days=8),
                    Order.pickup_status.is_not(None)
                    | scoped(Payment, business.id)
                    .where(
                        Payment.order_id == Order.id,
                        Payment.kind == "payment",
                        Payment.status.in_(("pending", "failed")),
                    )
                    .exists(),
                )
                .group_by(Order.pickup_from)
            )
        )
        .tuples()
        .all()
    )
    capacity = pickup_setting(business, "pickup_capacity", 10)
    result: dict[datetime, PublicPickupWindow] = {}
    for offset in range(7):
        day = now.date() + timedelta(days=offset)
        for member in staff:
            windows = windows_on(availability.hours.get(member.id, []), day)
            away = availability.closures + availability.time_off.get(member.id, [])
            for start_time, end_time in windows or []:
                start = datetime.combine(day, start_time, tzinfo=tz)
                end = datetime.combine(day, end_time, tzinfo=tz)
                while start + timedelta(hours=1) <= end:
                    finish = start + timedelta(hours=1)
                    if (
                        start >= earliest
                        and start not in result
                        and counts.get(start, 0) < capacity
                        and not any(
                            window.starts_at < finish and window.ends_at > start for window in away
                        )
                    ):
                        result[start] = PublicPickupWindow(starts_at=start, ends_at=finish)
                    start = finish
    return sorted(result.values(), key=lambda value: value.starts_at)


async def run_reap_unpaid_orders(db: AsyncSession, gateway: PaymentGateway, now: datetime) -> int:
    businesses = (await db.execute(select(Business).where(Business.status == "active"))).scalars()
    reaped = 0
    for business in businesses:
        if business.stripe_account_id is None:
            continue
        orders = (
            (
                await db.execute(
                    scoped(Order, business.id)
                    .where(
                        Order.source == "online",
                        Order.status == "open",
                        Order.pickup_status.is_(None),
                        Order.created_at <= now - timedelta(minutes=30),
                    )
                    .with_for_update(skip_locked=True)
                )
            )
            .scalars()
            .all()
        )
        for order in orders:
            state, _ = await ledger.order_state(db, order)
            if state != "open":
                continue
            payments = (
                (
                    await db.execute(
                        scoped(Payment, business.id)
                        .where(
                            Payment.order_id == order.id,
                            Payment.kind == "payment",
                        )
                        .with_for_update()
                    )
                )
                .scalars()
                .all()
            )
            if any(payment.status == "succeeded" for payment in payments):
                continue
            try:
                for payment in payments:
                    if (
                        payment.provider == "stripe"
                        and payment.provider_ref is not None
                        and payment.status in ("pending", "failed")
                    ):
                        await gateway.cancel_payment_intent(
                            business.stripe_account_id, payment_intent_id=payment.provider_ref
                        )
                        payment.status = "canceled"
            except AppError:
                continue
            order.status = "void"
            db.add(
                Audit(
                    id=new_id("audit"),
                    business_id=business.id,
                    action="order.expire",
                    entity_type="order",
                    entity_id=order.id,
                    changes={},
                )
            )
            reaped += 1
    await db.commit()
    return reaped
