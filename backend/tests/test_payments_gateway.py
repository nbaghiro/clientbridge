import asyncio
from datetime import UTC, datetime
from typing import cast

import pytest
import stripe

from clientbridge.core.errors import (
    AppError,
    CardDeclined,
    Conflict,
    NotFound,
    PaymentActionRequired,
    PaymentsNotConfigured,
)
from clientbridge.integrations import stripe as stripe_module
from clientbridge.integrations.stripe import (
    DisputeEvidence,
    PlanItem,
    PlanPriceRef,
    PostalAddress,
    StripeGateway,
    plan_item_changes,
    plan_subscription_from,
)


def _missing(param: str) -> stripe.InvalidRequestError:
    return stripe.InvalidRequestError("No such object", param, code="resource_missing")


def _raises(exc: Exception) -> object:
    async def call(*args: object, **kwargs: object) -> object:
        raise exc

    return call


@pytest.fixture
def gateway(monkeypatch: pytest.MonkeyPatch) -> StripeGateway:
    monkeypatch.setattr(stripe, "api_key", stripe.api_key)
    return StripeGateway("sk_test_unit", "", "CA")


async def test_refund_of_a_payment_from_another_account_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.Refund, "create_async", _raises(_missing("payment_intent")))
    with pytest.raises(Conflict):
        await gateway.refund(
            "acct_x", payment_intent_id="pi_old", amount_cents=100, idempotency_key="k"
        )


async def test_cancel_of_a_subscription_from_another_account_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.Subscription, "cancel_async", _raises(_missing("id")))
    with pytest.raises(Conflict):
        await gateway.cancel_subscription("acct_x", subscription_id="sub_old")


def _intent_with(status: str) -> object:
    async def retrieve(*args: object, **kwargs: object) -> object:
        return stripe.PaymentIntent.construct_from({"id": "pi_x", "status": status}, "sk_test")

    return retrieve


async def test_canceling_an_intent_already_canceled_succeeds(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    unexpected = stripe.InvalidRequestError("unexpected state", None)
    monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", _raises(unexpected))
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _intent_with("canceled"))
    await gateway.cancel_payment_intent("acct_x", payment_intent_id="pi_x")


async def test_canceling_an_intent_that_went_through_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    unexpected = stripe.InvalidRequestError("unexpected state", None)
    monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", _raises(unexpected))
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _intent_with("processing"))
    with pytest.raises(Conflict) as refused:
        await gateway.cancel_payment_intent("acct_x", payment_intent_id="pi_x")
    assert refused.value.code == "payment_in_progress"


async def test_canceling_an_intent_the_account_doesnt_have_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", _raises(_missing("intent")))
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _raises(_missing("intent")))
    with pytest.raises(Conflict):
        await gateway.cancel_payment_intent("acct_x", payment_intent_id="pi_gone")


async def test_an_intents_status_is_read_from_stripe(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _intent_with("processing"))
    assert await gateway.payment_intent_status("acct_x", "pi_x") == "processing"


async def test_an_intents_status_is_unknown_when_stripe_cant_be_read(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _raises(_missing("intent")))
    assert await gateway.payment_intent_status("acct_x", "pi_gone") is None


async def test_an_intents_status_is_unknown_when_stripe_is_slow(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def slow(*args: object, **kwargs: object) -> object:
        await asyncio.sleep(1)
        raise AssertionError

    monkeypatch.setattr(stripe_module, "_STATUS_WAIT_S", 0.01)
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", slow)
    assert await gateway.payment_intent_status("acct_x", "pi_slow") is None


async def test_an_intents_status_is_unknown_on_a_server_without_stripe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(stripe, "api_key", stripe.api_key)
    monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", _raises(AssertionError()))
    assert await StripeGateway("", "", "CA").payment_intent_status("acct_x", "pi_x") is None


def _method_of(customer: str | None) -> object:
    async def retrieve(*args: object, **kwargs: object) -> object:
        return stripe.PaymentMethod.construct_from({"id": "pm_x", "customer": customer}, "sk_test")

    return retrieve


not_attached = stripe.InvalidRequestError(
    "The payment method you provided is not attached to a customer so detachment is impossible.",
    None,
)


async def test_detaching_a_method_stripe_already_detached_succeeds(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentMethod, "detach_async", _raises(not_attached))
    monkeypatch.setattr(stripe.PaymentMethod, "retrieve_async", _method_of(None))
    await gateway.detach_payment_method("acct_x", payment_method_id="pm_x")


async def test_detaching_a_method_stripe_no_longer_has_succeeds(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentMethod, "detach_async", _raises(_missing("payment_method")))
    monkeypatch.setattr(stripe.PaymentMethod, "retrieve_async", _raises(_missing("id")))
    await gateway.detach_payment_method("acct_x", payment_method_id="pm_gone")


async def test_a_detach_stripe_refuses_for_an_attached_method_still_fails(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    refused = stripe.InvalidRequestError("refused", None)
    monkeypatch.setattr(stripe.PaymentMethod, "detach_async", _raises(refused))
    monkeypatch.setattr(stripe.PaymentMethod, "retrieve_async", _method_of("cus_x"))
    with pytest.raises(stripe.InvalidRequestError) as failed:
        await gateway.detach_payment_method("acct_x", payment_method_id="pm_x")
    assert failed.value is refused
    unreadable = stripe.InvalidRequestError("unreadable", None)
    monkeypatch.setattr(stripe.PaymentMethod, "retrieve_async", _raises(unreadable))
    with pytest.raises(stripe.InvalidRequestError) as failed:
        await gateway.detach_payment_method("acct_x", payment_method_id="pm_x")
    assert failed.value is refused


@pytest.mark.parametrize(
    "failure",
    [
        stripe.APIConnectionError("timed out"),
        stripe.RateLimitError("too many"),
        stripe.PermissionError("revoked"),
    ],
)
async def test_a_cancel_stripe_cant_answer_is_an_app_error(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, failure: stripe.StripeError
) -> None:
    monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", _raises(failure))
    with pytest.raises(AppError) as refused:
        await gateway.cancel_payment_intent("acct_x", payment_intent_id="pi_x")
    assert refused.value.code == "payment_provider_error"


async def test_a_cancel_whose_recheck_times_out_is_an_app_error(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    unexpected = stripe.InvalidRequestError("unexpected state", None)
    monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", _raises(unexpected))
    monkeypatch.setattr(
        stripe.PaymentIntent, "retrieve_async", _raises(stripe.APIConnectionError("timed out"))
    )
    with pytest.raises(AppError) as refused:
        await gateway.cancel_payment_intent("acct_x", payment_intent_id="pi_x")
    assert refused.value.code == "payment_provider_error"


async def test_charge_of_a_card_from_another_account_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.PaymentIntent, "create_async", _raises(_missing("payment_method")))
    with pytest.raises(Conflict):
        await gateway.create_payment_intent(
            "acct_x",
            amount_cents=100,
            currency="CAD",
            customer_id="cus_x",
            application_fee_cents=2,
            metadata={},
            idempotency_key="k",
            payment_method="pm_old",
        )


@pytest.mark.parametrize(("card_only", "allowed"), [(True, ["card"]), (False, None)])
async def test_a_card_typed_by_staff_allows_only_cards(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, card_only: bool, allowed: object
) -> None:
    sent: dict[str, object] = {}

    async def create(**params: object) -> object:
        sent.update(params)
        return stripe.PaymentIntent.construct_from({"id": "pi_x", "client_secret": "s"}, "k")

    monkeypatch.setattr(stripe.PaymentIntent, "create_async", create)
    await gateway.create_payment_intent(
        "acct_x",
        amount_cents=100,
        currency="CAD",
        customer_id=None,
        application_fee_cents=2,
        metadata={},
        idempotency_key="k",
        card_only=card_only,
    )
    assert sent.get("allowed_payment_method_types") == allowed


async def test_other_invalid_requests_still_raise(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    invalid = stripe.InvalidRequestError("Amount too small", "amount", code="amount_too_small")
    monkeypatch.setattr(stripe.Refund, "create_async", _raises(invalid))
    with pytest.raises(stripe.InvalidRequestError):
        await gateway.refund("acct_x", payment_intent_id="pi", amount_cents=1, idempotency_key="k")


PRODUCTS = {
    "premium_month": ("clientbridge_premium", "month"),
    "premium_year": ("clientbridge_premium", "year"),
    "team_month": ("clientbridge_team", "month"),
    "team_year": ("clientbridge_team", "year"),
    "seat_month": ("clientbridge_seat", "month"),
}


def _price(key: str, *, keyed: bool = True) -> dict[str, object]:
    product, interval = PRODUCTS[key]
    return {
        "id": f"price_{key}",
        "object": "price",
        "lookup_key": key if keyed else None,
        "product": product,
        "recurring": {"interval": interval},
    }


def _subscription(*items: tuple[str, str, int]) -> dict[str, object]:
    return {
        "id": "sub_plan",
        "object": "subscription",
        "status": "trialing",
        "customer_account": "acct_paying",
        "metadata": {"business_id": "bz_birchbark"},
        "cancel_at_period_end": False,
        "trial_end": 1_900_000_000,
        "items": {
            "object": "list",
            "data": [
                {
                    "id": item_id,
                    "object": "subscription_item",
                    "quantity": quantity,
                    "current_period_end": 1_900_000_000,
                    "price": _price(key.removesuffix("~"), keyed=not key.endswith("~")),
                }
                for item_id, key, quantity in items
            ],
        },
    }


@pytest.fixture
def prices(monkeypatch: pytest.MonkeyPatch) -> dict[str, list[str]]:
    monkeypatch.setattr(stripe_module, "_PLAN_PRICES", {})
    asked: dict[str, list[str]] = {"keys": []}

    async def list_prices(**params: object) -> stripe.ListObject[stripe.Price]:
        keys = cast(list[str], params["lookup_keys"])
        asked["keys"] += keys
        known = [_price(k) for k in keys if k in PRODUCTS]
        return stripe.ListObject.construct_from({"object": "list", "data": known}, "sk")

    monkeypatch.setattr(stripe.Price, "list_async", list_prices)
    return asked


async def test_plan_checkout_bills_the_account_with_flexible_mode_tax_and_the_trial(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, prices: dict[str, list[str]]
) -> None:
    captured: dict[str, object] = {}

    async def create(**params: object) -> stripe.checkout.Session:
        captured.update(params)
        return stripe.checkout.Session.construct_from({"id": "cs_1", "url": "https://c"}, "sk")

    monkeypatch.setattr(stripe.checkout.Session, "create_async", create)
    trial_end = datetime(2030, 1, 15, tzinfo=UTC)
    url = await gateway.create_plan_checkout(
        "acct_paying",
        items=[PlanItem("premium_month"), PlanItem("seat_month", 2)],
        business_id="bz_birchbark",
        trial_end=trial_end,
        success_url="https://app/setup/plan?done=1",
        cancel_url="https://app/setup/plan",
        attempt="1",
    )
    assert url == "https://c"
    assert captured["mode"] == "subscription" and captured["customer_account"] == "acct_paying"
    # an owner abroad still pays the CAD price, not Stripe's conversion of it
    assert captured["adaptive_pricing"] == {"enabled": False}
    assert captured["line_items"] == [
        {"price": "price_premium_month", "quantity": 1},
        {"price": "price_seat_month", "quantity": 2},
    ]
    assert captured["subscription_data"] == {
        "billing_mode": {"type": "flexible"},
        "metadata": {"business_id": "bz_birchbark"},
        "trial_end": int(trial_end.timestamp()),
    }
    assert captured["automatic_tax"] == {"enabled": True}
    assert captured["idempotency_key"] == "plan-checkout:bz_birchbark:1"
    await gateway.create_plan_checkout(
        "acct_paying",
        items=[PlanItem("premium_year")],
        business_id="bz_birchbark",
        trial_end=None,
        success_url="https://app/setup/plan?done=1",
        cancel_url="https://app/setup/plan",
        attempt="2",
    )
    assert prices["keys"] == ["premium_month", "seat_month", "premium_year"]
    assert "trial_end" not in cast(dict[str, object], captured["subscription_data"])


async def test_a_price_missing_from_stripe_means_billing_is_not_set_up(
    gateway: StripeGateway, prices: dict[str, list[str]]
) -> None:
    with pytest.raises(PaymentsNotConfigured):
        await gateway.create_plan_checkout(
            "acct_paying",
            items=[PlanItem("gone_month")],
            business_id="bz_birchbark",
            trial_end=None,
            success_url="https://app",
            cancel_url="https://app",
            attempt="k",
        )


async def test_portal_uses_our_configuration_and_needs_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    async def create(**params: object) -> stripe.billing_portal.Session:
        captured.update(params)
        return stripe.billing_portal.Session.construct_from({"url": "https://portal"}, "sk")

    monkeypatch.setattr(stripe.billing_portal.Session, "create_async", create)
    unset = StripeGateway("sk_test_unit", "", "CA")
    with pytest.raises(PaymentsNotConfigured):
        await unset.create_portal_session("acct_paying", return_url="https://app/setup/plan")
    gateway = StripeGateway("sk_test_unit", "", "CA", portal_configuration="bpc_ours")
    url = await gateway.create_portal_session("acct_paying", return_url="https://app/setup/plan")
    assert url == "https://portal"
    assert captured == {
        "customer_account": "acct_paying",
        "configuration": "bpc_ours",
        "return_url": "https://app/setup/plan",
    }


async def test_plan_change_swaps_the_price_and_drops_the_seat_item(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, prices: dict[str, list[str]]
) -> None:
    current = _subscription(("si_plan", "premium_month", 1), ("si_seat", "seat_month", 3))
    captured: dict[str, object] = {}

    async def retrieve(subscription_id: str, **params: object) -> stripe.Subscription:
        return stripe.Subscription.construct_from(current, "sk")

    async def modify(subscription_id: str, **params: object) -> stripe.Subscription:
        captured.update(params)
        return stripe.Subscription.construct_from(_subscription(("si_team", "team_month", 1)), "sk")

    monkeypatch.setattr(stripe.Subscription, "retrieve_async", retrieve)
    monkeypatch.setattr(stripe.Subscription, "modify_async", modify)
    result = await gateway.set_plan_items(
        "sub_plan", items=[PlanItem("team_month")], idempotency_key="plan-change-1"
    )
    assert captured["items"] == [
        {"id": "si_plan", "deleted": True},
        {"id": "si_seat", "deleted": True},
        {"price": "price_team_month", "quantity": 1},
    ]
    assert captured["proration_behavior"] == "create_prorations"
    assert str(captured["idempotency_key"]).startswith("plan-change-1:")
    assert [(i.product, i.interval) for i in result.items] == [("clientbridge_team", "month")]
    fetched = await gateway.get_plan_subscription("sub_plan")
    assert [(i.product, i.quantity) for i in fetched.items] == [
        ("clientbridge_premium", 1),
        ("clientbridge_seat", 3),
    ]


def test_seat_changes_keep_the_items_that_stay() -> None:
    current = _subscription(("si_plan", "premium_month", 1), ("si_seat", "seat_month", 3))
    refs = {key: PlanPriceRef(f"price_{key}", *PRODUCTS[key]) for key in PRODUCTS}
    keep = [PlanItem("premium_month"), PlanItem("seat_month", 4)]
    assert plan_item_changes(current, keep, refs) == [{"id": "si_seat", "quantity": 4}]
    first_seat = plan_item_changes(_subscription(("si_plan", "premium_month", 1)), keep, refs)
    assert first_seat == [{"price": "price_seat_month", "quantity": 4}]


def test_a_platform_subscription_parses_with_its_business_and_items() -> None:
    sub = plan_subscription_from(
        _subscription(("si_plan", "premium_year", 1), ("si_seat", "seat_month", 2))
    )
    assert sub.customer_account == "acct_paying" and sub.business_id == "bz_birchbark"
    assert [(i.product, i.interval, i.quantity) for i in sub.items] == [
        ("clientbridge_premium", "year", 1),
        ("clientbridge_seat", "month", 2),
    ]
    assert sub.items[0].current_period_end == datetime.fromtimestamp(1_900_000_000, tz=UTC)
    assert sub.trial_end == sub.items[0].current_period_end and not sub.cancel_at_period_end
    assert (sub.cancel_at, sub.ended_at, sub.payment_failed) == (None, None, False)


@pytest.mark.parametrize(
    ("fields", "failed"),
    [
        ({"status": "unpaid"}, True),
        ({"cancellation_details": {"reason": "payment_failed"}}, True),
        ({"cancellation_details": {"reason": "cancellation_requested"}}, False),
    ],
)
def test_a_platform_subscription_names_its_end_and_whether_a_payment_ended_it(
    fields: dict[str, object], failed: bool
) -> None:
    ended = {"cancel_at": 1_900_000_100, "ended_at": 1_900_000_200}
    sub = plan_subscription_from(_subscription(("si_plan", "team_month", 1)) | ended | fields)
    assert sub.cancel_at == datetime.fromtimestamp(1_900_000_100, tz=UTC)
    assert sub.ended_at == datetime.fromtimestamp(1_900_000_200, tz=UTC)
    assert sub.payment_failed is failed


ADDRESS = PostalAddress("1207 Government Street", "Victoria", "BC", "V8W 1Y9")


PLAN_CUSTOMER = {
    "capabilities": {"automatic_indirect_tax": {"requested": True}},
    "shipping": {
        "name": "Birch & Bark",
        "address": {
            "line1": "1207 Government Street",
            "city": "Victoria",
            "state": "BC",
            "postal_code": "V8W 1Y9",
            "country": "CA",
        },
    },
}


async def test_a_plan_is_taxed_at_the_business_address_not_the_owners(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    updates: list[dict[str, object]] = []

    async def update(account_id: str, params: dict[str, object]) -> None:
        updates.append(params)

    monkeypatch.setattr(gateway.client.v2.core.accounts, "update_async", update)
    await gateway.set_plan_address("acct_x", business_name="Birch & Bark", address=ADDRESS)
    assert updates == [{"configuration": {"customer": PLAN_CUSTOMER}}]


async def test_only_an_account_that_can_be_a_merchant_carries_the_dashboard_and_responsibilities(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[dict[str, object]] = []

    async def create(params: dict[str, object], options: object = None) -> stripe.StripeObject:
        sent.append(params)
        return stripe.StripeObject.construct_from({"id": "acct_new"}, "sk")

    async def update(account_id: str, params: dict[str, object]) -> None:
        sent.append(params)

    monkeypatch.setattr(gateway.client.v2.core.accounts, "create_async", create)
    monkeypatch.setattr(gateway.client.v2.core.accounts, "update_async", update)
    await gateway.create_connected_account(
        business_name="Birch & Bark", email=None, configurations=("customer",), address=ADDRESS
    )
    await gateway.add_merchant_configuration("acct_new", business_name="Birch & Bark", email=None)
    await gateway.create_connected_account(
        business_name="Birch & Bark", email=None, configurations=("merchant",)
    )
    carried = [
        (params.get("dashboard"), cast(dict[str, object], params["defaults"])["responsibilities"])
        for params in sent[1:]
    ]
    assert carried == [("none", stripe_module.RESPONSIBILITIES)] * 2
    assert "dashboard" not in sent[0]
    assert "responsibilities" not in cast(dict[str, object], sent[0]["defaults"])


async def test_a_plan_only_account_starts_taxed_at_the_business_address(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    created: list[dict[str, object]] = []

    async def create(params: dict[str, object], options: object = None) -> stripe.StripeObject:
        created.append(params)
        return stripe.StripeObject.construct_from({"id": "acct_new"}, "sk")

    monkeypatch.setattr(gateway.client.v2.core.accounts, "create_async", create)
    account = await gateway.create_connected_account(
        business_name="Birch & Bark", email=None, configurations=("customer",), address=ADDRESS
    )
    assert account == "acct_new"
    (params,) = created
    assert params["configuration"] == {"customer": PLAN_CUSTOMER}
    assert params["identity"] == {"country": "ca"}


def test_a_subscriber_keeps_their_plan_item_after_its_lookup_key_moves() -> None:
    # "~" marks an old price whose lookup key moved to a new price with transfer_lookup_key
    current = _subscription(("si_plan", "premium_month~", 1), ("si_seat", "seat_month", 3))
    sub = plan_subscription_from(current)
    assert [(i.product, i.interval, i.quantity) for i in sub.items] == [
        ("clientbridge_premium", "month", 1),
        ("clientbridge_seat", "month", 3),
    ]
    refs = {key: PlanPriceRef(f"price_new_{key}", *PRODUCTS[key]) for key in PRODUCTS}
    wanted = [PlanItem("premium_month"), PlanItem("seat_month", 4)]
    assert plan_item_changes(current, wanted, refs) == [{"id": "si_seat", "quantity": 4}]
    yearly = plan_item_changes(current, [PlanItem("premium_year")], refs)
    assert yearly == [
        {"id": "si_plan", "deleted": True},
        {"id": "si_seat", "deleted": True},
        {"price": "price_new_premium_year", "quantity": 1},
    ]


async def test_plan_items_already_in_place_send_nothing_and_changes_key_on_their_body(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, prices: dict[str, list[str]]
) -> None:
    current = _subscription(("si_plan", "premium_month", 1), ("si_seat", "seat_month", 3))
    sent: list[dict[str, object]] = []

    async def retrieve(subscription_id: str, **params: object) -> stripe.Subscription:
        return stripe.Subscription.construct_from(current, "sk")

    async def modify(subscription_id: str, **params: object) -> stripe.Subscription:
        sent.append(params)
        return stripe.Subscription.construct_from(current, "sk")

    monkeypatch.setattr(stripe.Subscription, "retrieve_async", retrieve)
    monkeypatch.setattr(stripe.Subscription, "modify_async", modify)
    same = [PlanItem("premium_month"), PlanItem("seat_month", 3)]
    await gateway.set_plan_items("sub_plan", items=same, idempotency_key="seats")
    assert sent == []
    for seats in (4, 5):
        more = [PlanItem("premium_month"), PlanItem("seat_month", seats)]
        await gateway.set_plan_items("sub_plan", items=more, idempotency_key="seats")
    first, second = (str(params["idempotency_key"]) for params in sent)
    assert first.startswith("seats:") and second.startswith("seats:") and first != second


async def test_a_price_gone_from_stripe_reads_as_none(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.Price, "retrieve_async", _raises(_missing("price")))
    assert await gateway.get_price("acct_x", "price_deleted") is None


def test_gateways_share_one_stripe_client_per_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(stripe, "api_key", stripe.api_key)
    first = StripeGateway("sk_test_shared", "", "CA")
    second = StripeGateway("sk_test_shared", "", "CA")
    other = StripeGateway("sk_test_other", "", "CA")
    assert first.client is second.client and first.client is not other.client


async def test_closing_plan_checkouts_expires_other_tabs_and_finds_a_paid_one(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    def session(sid: str, attempt: str, sub: str | None = None) -> dict[str, object]:
        return {
            "id": sid,
            "object": "checkout.session",
            "mode": "subscription",
            "metadata": {"attempt": attempt},
            "subscription": sub,
        }

    listed = {
        "open": [session("cs_other", "a"), session("cs_mine", "b")],
        "complete": [session("cs_done", "c", "sub_done")],
    }
    expired: list[str] = []

    async def list_sessions(**params: object) -> stripe.ListObject[stripe.checkout.Session]:
        rows = listed[str(params["status"])]
        return stripe.ListObject.construct_from({"object": "list", "data": rows}, "sk")

    async def expire(session_id: str, **params: object) -> None:
        expired.append(session_id)

    async def retrieve(subscription_id: str, **params: object) -> stripe.Subscription:
        status = {"sub_done": "active", "sub_unpaid": "unpaid"}.get(subscription_id, "canceled")
        return stripe.Subscription.construct_from({"id": subscription_id, "status": status}, "sk")

    monkeypatch.setattr(stripe.checkout.Session, "list_async", list_sessions)
    monkeypatch.setattr(stripe.checkout.Session, "expire_async", expire)
    monkeypatch.setattr(stripe.Subscription, "retrieve_async", retrieve)
    paid = await gateway.close_plan_checkouts("acct_paying", keep="b")
    assert paid is not None and paid.id == "sub_done"
    assert expired == ["cs_other"]
    listed["complete"] = [session("cs_old", "d", "sub_old")]
    assert await gateway.close_plan_checkouts("acct_paying", keep="b") is None
    # Stripe stops billing an unpaid subscription, so it does not block a new Checkout
    listed["complete"] = [session("cs_unpaid", "e", "sub_unpaid")]
    assert await gateway.close_plan_checkouts("acct_paying", keep="b") is None


async def test_a_duplicate_plan_subscription_refunds_each_paid_invoice_payment(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    refunds: list[tuple[str, str]] = []

    async def list_invoices(**params: object) -> stripe.ListObject[stripe.Invoice]:
        assert params["subscription"] == "sub_dup" and params["status"] == "paid"
        rows = [{"id": "in_first", "object": "invoice"}]
        return stripe.ListObject.construct_from({"object": "list", "data": rows}, "sk")

    async def list_payments(**params: object) -> stripe.ListObject[stripe.InvoicePayment]:
        rows = [
            {
                "id": "inpay_1",
                "object": "invoice_payment",
                "payment": {"type": "payment_intent", "payment_intent": "pi_first"},
            },
            {"id": "inpay_2", "object": "invoice_payment", "payment": {"type": "charge"}},
        ]
        return stripe.ListObject.construct_from({"object": "list", "data": rows}, "sk")

    async def refund(**params: object) -> stripe.Refund:
        refunds.append((str(params["payment_intent"]), str(params["idempotency_key"])))
        return stripe.Refund.construct_from({"id": "re_1", "amount": 5649}, "sk")

    monkeypatch.setattr(stripe.Invoice, "list_async", list_invoices)
    monkeypatch.setattr(stripe.InvoicePayment, "list_async", list_payments)
    monkeypatch.setattr(stripe.Refund, "create_async", refund)
    assert await gateway.refund_plan_subscription("sub_dup") == 5649
    assert refunds == [("pi_first", "plan-duplicate:pi_first")]


async def test_shutdown_replaces_stripe_clients_and_transport() -> None:
    first = StripeGateway("sk_test_lifecycle", "", "CA")
    transport = stripe.default_http_client
    await stripe_module.close_stripe_client()
    assert stripe.default_http_client is None
    second = StripeGateway("sk_test_lifecycle", "", "CA")
    assert second.client is not first.client
    assert stripe.default_http_client is not transport
    await stripe_module.close_stripe_client()
    await stripe_module.close_stripe_client()


async def test_customer_creation_has_a_stable_provider_key(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[dict[str, object]] = []
    updates: list[dict[str, object]] = []

    async def create(**kwargs: object) -> stripe.Customer:
        calls.append(kwargs)
        return stripe.Customer.construct_from({"id": "cus_client"}, "sk_test_unit")

    async def update(identity: str, **kwargs: object) -> stripe.Customer:
        assert identity == "cus_client"
        updates.append(kwargs)
        return stripe.Customer.construct_from({"id": identity}, "sk_test_unit")

    monkeypatch.setattr(stripe.Customer, "create_async", create)
    monkeypatch.setattr(stripe.Customer, "modify_async", update)
    for name in ("Robin", "Robin Updated"):
        assert (
            await gateway.create_customer(
                "acct_business", name=name, idempotency_key="customer:bz_one:cl_one"
            )
            == "cus_client"
        )
    assert calls[0] == calls[1]
    assert "name" not in calls[0] and "email" not in calls[0]
    assert calls[0]["stripe_account"] == "acct_business"
    assert calls[0]["idempotency_key"] == "customer:bz_one:cl_one"
    assert updates[-1]["name"] == "Robin Updated"


async def test_available_balance_excludes_pending_funds(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def retrieve(**kwargs: object) -> stripe.Balance:
        assert kwargs["stripe_account"] == "acct_business"
        return stripe.Balance.construct_from(
            {
                "available": [{"currency": "cad", "amount": 400}],
                "pending": [{"currency": "cad", "amount": 600}],
            },
            "sk_test_unit",
        )

    monkeypatch.setattr(stripe.Balance, "retrieve_async", retrieve)
    assert (await gateway.get_balance("acct_business", currency="CAD")).available_cents == 400
    assert await gateway.get_balance_cents("acct_business", currency="CAD") == 1000


async def test_terminal_charge_attaches_the_business_customer(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def create(**kwargs: object) -> stripe.PaymentIntent:
        assert kwargs["stripe_account"] == "acct_business"
        assert kwargs["customer"] == "cus_client"
        return stripe.PaymentIntent.construct_from(
            {"id": "pi_sale", "client_secret": "secret", "payment_method_types": ["card_present"]},
            "sk_test_unit",
        )

    monkeypatch.setattr(stripe.PaymentIntent, "create_async", create)
    await gateway.create_terminal_payment_intent(
        "acct_business",
        amount_cents=1000,
        currency="CAD",
        application_fee_cents=20,
        metadata={},
        idempotency_key="sale",
        customer_id="cus_client",
    )


def _locked() -> stripe.RateLimitError:
    return stripe.RateLimitError("busy", json_body={"error": {"code": "lock_timeout"}})


async def test_a_read_of_an_object_stripe_is_still_writing_is_tried_again(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe_module, "LOCK_RETRY_DELAYS", (0, 0))
    answers: list[Exception | None] = [_locked(), _locked(), None]

    async def retrieve(identity: str, **params: object) -> stripe.Dispute:
        failure = answers.pop(0)
        if failure is not None:
            raise failure
        return stripe.Dispute.construct_from({"id": identity, "status": "won"}, "sk_test")

    monkeypatch.setattr(stripe.Dispute, "retrieve_async", retrieve)
    dispute = await gateway.retrieve("acct_business", "dispute", "du_x")
    assert dispute["status"] == "won" and answers == []


@pytest.mark.parametrize("failure,calls", [(_locked(), 3), (stripe.RateLimitError("slow down"), 1)])
async def test_a_read_stops_after_its_retries_and_never_retries_a_plain_rate_limit(
    gateway: StripeGateway,
    monkeypatch: pytest.MonkeyPatch,
    failure: stripe.StripeError,
    calls: int,
) -> None:
    monkeypatch.setattr(stripe_module, "LOCK_RETRY_DELAYS", (0, 0))
    made: list[str] = []

    async def retrieve(identity: str, **params: object) -> stripe.Dispute:
        made.append(identity)
        raise failure

    monkeypatch.setattr(stripe.Dispute, "retrieve_async", retrieve)
    with pytest.raises(stripe.RateLimitError):
        await gateway.retrieve("acct_business", "dispute", "du_x")
    assert len(made) == calls


@pytest.mark.parametrize(
    "code,param,missing",
    [("resource_missing", "id", True), (None, "id", True), ("parameter_unknown", "foo", False)],
)
async def test_payout_retrieve_maps_only_a_bad_id_to_not_found(
    gateway: StripeGateway,
    monkeypatch: pytest.MonkeyPatch,
    code: str | None,
    param: str,
    missing: bool,
) -> None:
    async def retrieve(identity: str, **params: object) -> stripe.Payout:
        raise stripe.InvalidRequestError("refused", param, code=code)

    monkeypatch.setattr(stripe.Payout, "retrieve_async", retrieve)
    with pytest.raises(NotFound if missing else stripe.InvalidRequestError):
        await gateway.retrieve("acct_business", "payout", "po_any")


async def test_balance_transactions_list_from_a_time_or_for_one_source(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[dict[str, object]] = []

    async def listing(**kwargs: object) -> stripe.ListObject[stripe.BalanceTransaction]:
        calls.append(kwargs)
        return stripe.ListObject[stripe.BalanceTransaction].construct_from(
            {"data": [], "has_more": False, "url": "/v1/balance_transactions"}, "sk_test_unit"
        )

    monkeypatch.setattr(stripe.BalanceTransaction, "list_async", listing)
    await gateway.balance_transactions("acct_business", since=1700000000)
    await gateway.balance_transactions("acct_business", source="po_one")
    assert calls == [
        {"stripe_account": "acct_business", "limit": 100, "created": {"gte": 1700000000}},
        {"stripe_account": "acct_business", "limit": 100, "source": "po_one"},
    ]


async def test_payout_list_reads_only_the_recent_page(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[dict[str, object]] = []

    async def listing(**kwargs: object) -> stripe.ListObject[stripe.Payout]:
        calls.append(kwargs)
        return stripe.ListObject[stripe.Payout].construct_from(
            {"data": [{"id": "po_recent", "object": "payout"}], "has_more": True}, "sk_test_unit"
        )

    monkeypatch.setattr(stripe.Payout, "list_async", listing)
    page = await gateway.list_payouts("acct_business", "po_previous")
    assert page.payouts == [{"id": "po_recent", "object": "payout"}]
    assert page.next_cursor == "po_recent"
    assert calls == [
        {"stripe_account": "acct_business", "limit": 24, "starting_after": "po_previous"}
    ]


@pytest.mark.parametrize(
    ("code", "refusal"),
    [
        ("card_declined", CardDeclined),
        ("subscription_payment_intent_requires_action", PaymentActionRequired),
    ],
)
async def test_a_first_membership_charge_stripe_refuses_names_why(
    gateway: StripeGateway,
    monkeypatch: pytest.MonkeyPatch,
    code: str,
    refusal: type[AppError],
) -> None:
    failure = stripe.CardError("refused", None, code)
    monkeypatch.setattr(stripe.Subscription, "create_async", _raises(failure))
    with pytest.raises(refusal):
        await gateway.create_subscription(
            "acct_x",
            customer_id="cus_x",
            price_id="price_x",
            payment_method_id="pm_x",
            metadata={},
            application_fee_percent=0.3,
        )


@pytest.mark.parametrize("readable", [True, False])
async def test_account_read_lists_the_banks_and_survives_a_bank_list_stripe_refuses(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch, readable: bool
) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    async def retrieve(account_id: str, params: object = None) -> stripe.StripeObject:
        return stripe.StripeObject.construct_from({"id": account_id}, "sk")

    async def listing(account_id: str, **params: object) -> stripe.ListObject[stripe.BankAccount]:
        calls.append((account_id, params))
        if not readable:
            raise stripe.APIConnectionError("timed out")
        bank = {"object": "bank_account", "currency": "usd", "default_for_currency": True}
        return stripe.ListObject[stripe.BankAccount].construct_from(
            {"data": [{**bank, "status": "errored"}]}, "sk"
        )

    monkeypatch.setattr(gateway.client.v2.core.accounts, "retrieve_async", retrieve)
    monkeypatch.setattr(stripe.Account, "list_external_accounts_async", listing)
    status = await gateway.get_account("acct_x")
    assert calls == [("acct_x", {"object": "bank_account", "limit": 100})]
    expected = (True, True) if readable else (None, None)
    assert (status.bank_errored, status.foreign_bank) == expected


def _disputes(*statuses: str) -> object:
    async def listed(*args: object, **kwargs: object) -> object:
        rows = [{"id": f"du_{i}", "status": status} for i, status in enumerate(statuses)]
        return stripe.ListObject.construct_from({"object": "list", "data": rows}, "sk_test")

    return listed


async def test_evidence_is_submitted_on_the_charges_open_dispute(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    sent: list[tuple[str, dict[str, object]]] = []

    async def modify(dispute_id: str, **params: object) -> object:
        sent.append((dispute_id, params))
        return stripe.Dispute.construct_from({"id": dispute_id}, "sk_test")

    monkeypatch.setattr(stripe.Dispute, "list_async", _disputes("lost", "needs_response"))
    monkeypatch.setattr(stripe.Dispute, "modify_async", modify)
    await gateway.submit_dispute_evidence(
        "acct_x",
        payment_intent_id="pi_x",
        evidence=DisputeEvidence("They came to the visit.", "Ada Lovelace"),
        idempotency_key="k",
    )
    assert sent == [
        (
            "du_1",
            {
                "evidence": {
                    "uncategorized_text": "They came to the visit.",
                    "customer_name": "Ada Lovelace",
                },
                "submit": True,
                "stripe_account": "acct_x",
                "idempotency_key": "k",
            },
        )
    ]


async def test_evidence_for_a_charge_with_no_open_dispute_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(stripe.Dispute, "list_async", _disputes("won"))
    with pytest.raises(Conflict) as refused:
        await gateway.submit_dispute_evidence(
            "acct_x",
            payment_intent_id="pi_x",
            evidence=DisputeEvidence("Summary", None),
            idempotency_key="k",
        )
    assert refused.value.code == "dispute_closed"


async def test_evidence_stripe_refuses_is_a_conflict(
    gateway: StripeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    refusal = stripe.InvalidRequestError("This dispute is already closed", None)
    monkeypatch.setattr(stripe.Dispute, "list_async", _disputes("under_review"))
    monkeypatch.setattr(stripe.Dispute, "modify_async", _raises(refusal))
    with pytest.raises(Conflict) as refused:
        await gateway.submit_dispute_evidence(
            "acct_x",
            payment_intent_id="pi_x",
            evidence=DisputeEvidence("Summary", None),
            idempotency_key="k",
        )
    assert refused.value.code == "dispute_closed"
