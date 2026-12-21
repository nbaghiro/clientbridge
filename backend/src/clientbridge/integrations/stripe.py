"""Stripe Connect adapter: Accounts v2 merchants, direct charges with an application fee."""

import asyncio
import hashlib
import json
import re
import unicodedata
from collections.abc import Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import cache
from types import CoroutineType
from typing import Concatenate, Literal, Protocol, cast

import stripe
from pydantic import BaseModel, ConfigDict, ValidationError
from stripe.params import (
    AccountSessionCreateParamsComponents,
    AccountSessionCreateParamsComponentsAccountManagementFeatures,
    BalanceTransactionListParams,
    CustomerCreateParams,
    DisputeModifyParamsEvidence,
    PaymentIntentCreateParams,
    PayoutListParams,
    SubscriptionModifyParamsItem,
)
from stripe.params.checkout import SessionCreateParamsSubscriptionData
from stripe.params.terminal import LocationCreateParamsAddress
from stripe.params.v2.core import (
    AccountCreateParams,
    AccountCreateParamsConfiguration,
    AccountCreateParamsConfigurationCustomer,
    AccountCreateParamsConfigurationMerchant,
    AccountCreateParamsDefaults,
    AccountCreateParamsDefaultsResponsibilities,
    AccountCreateParamsIdentity,
    AccountUpdateParams,
    AccountUpdateParamsConfigurationMerchant,
)

from clientbridge.core.config import get_settings
from clientbridge.core.errors import (
    AppError,
    CardDeclined,
    Conflict,
    NotFound,
    PaymentActionRequired,
    PaymentsNotConfigured,
    stripe_code,
)
from clientbridge.models.catalog import Frequency

# snapshot payloads are parsed at this version; the Connect webhook endpoint must use it too
STRIPE_API_VERSION = "2026-09-30.endive"
# Stripe takes its fee from the business and owns negative balances; set with the merchant config
RESPONSIBILITIES: AccountCreateParamsDefaultsResponsibilities = {
    "fees_collector": "stripe",
    "losses_collector": "stripe",
}
# connected accounts settle in this currency; a charge in another one pays Stripe's conversion fee
SETTLEMENT_CURRENCY = "cad"
ACCOUNT_EVENTS = (
    "v2.core.account[requirements].updated",
    "v2.core.account[configuration.merchant].capability_status_updated",
    "v2.core.account.closed",
)
# plan subscriptions live on the platform account, so these come from the platform endpoint
PLAN_EVENTS = (
    "customer.subscription.created",
    "customer.subscription.deleted",
    "customer.subscription.updated",
)


PAYMENT_EVENTS = (
    "account.external_account.created",
    "account.external_account.deleted",
    "account.external_account.updated",
    "charge.dispute.closed",
    "charge.dispute.created",
    "charge.dispute.funds_reinstated",
    "charge.dispute.funds_withdrawn",
    "charge.dispute.updated",
    "customer.subscription.deleted",
    "customer.subscription.updated",
    "invoice.payment_failed",
    "invoice.payment_succeeded",
    "mandate.updated",
    "payment_intent.canceled",
    "payment_intent.payment_failed",
    "payment_intent.succeeded",
    "payment_method.attached",
    "payment_method.automatically_updated",
    "payout.canceled",
    "payout.created",
    "payout.failed",
    "payout.paid",
    "refund.created",
    "refund.failed",
    "refund.updated",
    "setup_intent.setup_failed",
    "setup_intent.succeeded",
)


# Stripe asks for a read of an object it is still writing to be tried again shortly
LOCK_RETRY_DELAYS = (0.5, 1.0, 2.0)


def _missing(exc: stripe.InvalidRequestError) -> bool:
    return exc.code == "resource_missing"


def payment_descriptor(name: str) -> str | None:
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    descriptor = re.sub(r"[<>\\'\"*]", "", ascii_name).upper()
    descriptor = " ".join(descriptor.split())[:22].rstrip()
    return descriptor if len(descriptor) >= 5 and re.search("[A-Z]", descriptor) else None


type ConnectComponent = Literal["onboarding", "account", "notices", "payments", "payouts"]
type AccountConfiguration = Literal["merchant", "customer"]


@dataclass(frozen=True)
class RequirementError:
    requirement: str
    code: str  # such as verification_failed_id_number_match


@dataclass(frozen=True)
class ConnectAccount:
    id: str
    charges_enabled: bool
    payouts_enabled: bool
    disabled_reason: str | None
    currently_due: list[str]
    eventually_due: list[str]
    past_due: list[str]
    card_status: str | None  # card_payments: active, pending, restricted, unsupported or rejected
    current_deadline: int | None = None  # unix time Stripe pauses payouts if currently_due stays
    requirement_errors: tuple[RequirementError, ...] = ()
    payouts_hold: str | None = None  # Stripe's status_details code while payouts are off
    # None for both bank flags when the banks weren't listed; the mirror keeps its last read
    bank_errored: bool | None = False  # the payout bank failed; none go out until it is replaced
    foreign_bank: bool | None = False  # no CAD bank: Stripe converts payouts the books refuse

    @property
    def details_submitted(self) -> bool:
        """v2 has no such field; accepting the service agreement is the last onboarding step."""
        owed = [*self.currently_due, *self.eventually_due, *self.past_due]
        return not any(code.startswith(TERMS_REQUIREMENT) for code in owed)


TERMS_REQUIREMENT = "identity.attestations.terms_of_service"
_UNFIXABLE = ("contact_stripe", "no_resolution")


def _dict(value: object) -> dict[str, object]:
    return cast(dict[str, object], value) if isinstance(value, dict) else {}


def _rows(value: object) -> list[dict[str, object]]:
    return [_dict(row) for row in value] if isinstance(value, list) else []


def _unix(value: object) -> int | None:
    if not isinstance(value, str):
        return None
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def merchant_capability(data: dict[str, object], *path: str) -> dict[str, object]:
    node = _dict(_dict(_dict(data.get("configuration")).get("merchant")).get("capabilities"))
    for key in path:
        node = _dict(node.get(key))
    return node


def _blocked_reason(data: dict[str, object]) -> str | None:
    if data.get("closed") is True:
        return "closed"
    cards = merchant_capability(data, "card_payments")
    status = cards.get("status")
    details = _rows(cards.get("status_details"))
    first = details[0] if details else {}
    # a pending capability with no_resolution is Stripe's own review, not a block
    unfixable = status == "restricted" and first.get("resolution") in _UNFIXABLE
    if status in ("unsupported", "rejected") or unfixable:
        code = first.get("code")
        return code if isinstance(code, str) else str(status)
    return None


# a bank Stripe stops paying out to until the owner replaces it
FAILED_BANK_STATUSES = ("errored", "verification_failed")


def _bank_flags(banks: Sequence[dict[str, object]] | None) -> tuple[bool | None, bool | None]:
    """Whether the bank payouts go to has failed, and whether no bank takes CAD."""
    if banks is None:
        return None, None
    cad = [bank for bank in banks if bank.get("currency") == SETTLEMENT_CURRENCY]
    # a CAD balance pays out to the default CAD bank, or with none is converted to a default one
    payout_banks = [bank for bank in cad or banks if bank.get("default_for_currency") is True]
    errored = any(bank.get("status") in FAILED_BANK_STATUSES for bank in payout_banks)
    return errored, bool(banks) and not cad


def account_status_from(
    account_id: str, data: dict[str, object], banks: Sequence[dict[str, object]] | None = None
) -> ConnectAccount:
    """Parse an Accounts v2 object (with merchant configuration and requirements) into KYC state."""
    card_status = merchant_capability(data, "card_payments").get("status")
    requirements = _dict(data.get("requirements"))
    due: dict[str, list[str]] = {"currently_due": [], "eventually_due": [], "past_due": []}
    errors: list[RequirementError] = []
    for entry in _rows(requirements.get("entries")):
        code = entry.get("description")
        if not isinstance(code, str) or entry.get("awaiting_action_from") == "stripe":
            continue
        status = _dict(entry.get("minimum_deadline")).get("status")
        if isinstance(status, str) and status in due:
            due[status].append(code)
        errors += [
            RequirementError(code, error)
            for row in _rows(entry.get("errors"))
            if isinstance(error := row.get("code"), str)
        ]
    deadline = _dict(_dict(requirements.get("summary")).get("minimum_deadline")).get("time")
    payouts = merchant_capability(data, "stripe_balance", "payouts")
    held = _rows(payouts.get("status_details"))
    hold = held[0].get("code") if held and payouts.get("status") != "active" else None
    bank_errored, foreign_bank = _bank_flags(banks)
    return ConnectAccount(
        id=account_id,
        charges_enabled=card_status == "active",
        # the payouts capability stays active while Stripe sends nothing to a failed bank
        payouts_enabled=payouts.get("status") == "active" and bank_errored is not True,
        disabled_reason=_blocked_reason(data),
        currently_due=due["currently_due"],
        eventually_due=due["eventually_due"],
        past_due=due["past_due"],
        card_status=card_status if isinstance(card_status, str) else None,
        current_deadline=_unix(deadline),
        requirement_errors=tuple(errors),
        payouts_hold=hold if isinstance(hold, str) else None,
        bank_errored=bank_errored,
        foreign_bank=foreign_bank,
    )


@dataclass(frozen=True)
class GatewayEvent:
    id: str
    type: str
    data: dict[str, object]
    account: str | None = None  # the connected account a Connect event came from or is about
    created: datetime | None = None  # when Stripe raised it: the success time of a succeeded event
    api_version: str | None = None
    thin: bool = False  # an unversioned v2 notification; the handler fetches what it needs


THIN_EVENT = "v2.core.event"


def event_from(event: dict[str, object]) -> GatewayEvent:
    """A verified webhook body as a GatewayEvent; a thin event names the account it is about."""
    if event.get("object") == THIN_EVENT:
        related = _dict(event.get("related_object"))
        related_id = related.get("id")
        about_account = related.get("type") == "v2.core.account" and isinstance(related_id, str)
        return GatewayEvent(
            id=str(event["id"]),
            type=str(event["type"]),
            data={"related_object": related},
            account=str(related_id) if about_account else None,
            thin=True,
        )
    obj = _dict(_dict(event.get("data")).get("object"))
    account = event.get("account")
    version = event.get("api_version")
    created = event.get("created")
    return GatewayEvent(
        id=str(event["id"]),
        type=str(event["type"]),
        data=obj,
        account=str(account) if account else None,
        api_version=version if isinstance(version, str) else None,
        created=datetime.fromtimestamp(created, tz=UTC) if isinstance(created, int) else None,
    )


@dataclass(frozen=True)
class PostalAddress:
    line1: str
    city: str
    province: str
    postal_code: str
    line2: str | None = None


@dataclass(frozen=True)
class PaymentIntentResult:
    id: str
    client_secret: str


@dataclass(frozen=True)
class SetupIntentResult:
    id: str
    client_secret: str


@dataclass(frozen=True)
class SetupIntentState:
    id: str
    client_secret: str
    status: str
    customer_id: str | None
    payment_method: dict[str, object] | None
    mandate_id: str | None
    verification_url: str | None = None


@dataclass(frozen=True)
class MandateState:
    id: str
    status: str
    payment_method_id: str


@dataclass(frozen=True)
class AccountBalance:
    available_cents: int
    pending_cents: int


@dataclass(frozen=True)
class ChargeFees:
    processing_fee_cents: int
    application_fee_cents: int
    available_at: datetime | None


@dataclass(frozen=True)
class RefundResult:
    id: str
    status: str


@dataclass(frozen=True)
class DisputeEvidence:
    summary: str
    customer_name: str | None


@dataclass(frozen=True)
class PriceTerms:
    amount_cents: int
    currency: str
    interval_count: int
    frequency: str


@dataclass(frozen=True)
class SubscriptionResult:
    id: str
    status: str
    current_period_end: datetime


@dataclass(frozen=True)
class InvoicePaid:
    intent_id: str
    amount_cents: int


@dataclass(frozen=True)
class PlanItem:
    """An item a plan should have: the price that currently holds this lookup key."""

    lookup_key: str
    quantity: int = 1


@dataclass(frozen=True)
class PlanPriceRef:
    id: str
    product: str
    interval: str


@dataclass(frozen=True)
class SubscribedItem:
    """An item on a subscription, named by its fixed product id and billing interval."""

    product: str
    interval: str
    quantity: int
    current_period_end: datetime | None = None


@dataclass(frozen=True)
class PlanSubscription:
    id: str
    status: str
    customer_account: str | None
    business_id: str | None  # the metadata Checkout copied onto the subscription
    items: tuple[SubscribedItem, ...]
    cancel_at_period_end: bool
    trial_end: datetime | None
    created_at: datetime | None = None
    # flexible billing schedules a cancellation by its date, with cancel_at_period_end left false
    cancel_at: datetime | None = None
    ended_at: datetime | None = None
    payment_failed: bool = False  # Stripe gave up collecting, rather than the owner cancelling


def _moment(value: object) -> datetime | None:
    return datetime.fromtimestamp(value, tz=UTC) if isinstance(value, int) else None


def _identity(row: dict[str, object]) -> tuple[str, str] | None:
    # a price keeps its product and interval for life, while a lookup key can move to a new price
    price = _dict(row.get("price"))
    product = price.get("product")
    product_id = product if isinstance(product, str) else _dict(product).get("id")
    interval = _dict(price.get("recurring")).get("interval")
    if isinstance(product_id, str) and isinstance(interval, str):
        return product_id, interval
    return None


def plan_subscription_from(data: dict[str, object]) -> PlanSubscription:
    """A platform subscription (snapshot or fetched) with its items named by product."""
    items: list[SubscribedItem] = []
    for row in _rows(_dict(data.get("items")).get("data")):
        identity = _identity(row)
        quantity = row.get("quantity")
        if identity is not None:
            items.append(
                SubscribedItem(
                    *identity,
                    quantity=quantity if isinstance(quantity, int) else 1,
                    current_period_end=_moment(row.get("current_period_end")),
                )
            )
    customer_account = data.get("customer_account")
    business_id = _dict(data.get("metadata")).get("business_id")
    return PlanSubscription(
        id=str(data.get("id")),
        status=str(data.get("status")),
        customer_account=customer_account if isinstance(customer_account, str) else None,
        business_id=business_id if isinstance(business_id, str) else None,
        items=tuple(items),
        cancel_at_period_end=data.get("cancel_at_period_end") is True,
        trial_end=_moment(data.get("trial_end")),
        created_at=_moment(data.get("created")),
        cancel_at=_moment(data.get("cancel_at")),
        ended_at=_moment(data.get("ended_at")),
        payment_failed=data.get("status") == "unpaid"
        or _dict(data.get("cancellation_details")).get("reason") == "payment_failed",
    )


def plan_item_changes(
    subscription: dict[str, object],
    items: Sequence[PlanItem],
    prices: Mapping[str, PlanPriceRef],
) -> list[dict[str, object]]:
    """The item updates that leave exactly these items, keeping each matching item's own price."""
    # matching by product and interval keeps a subscriber on a price later replaced for new ones
    wanted = {
        (prices[item.lookup_key].product, prices[item.lookup_key].interval): item for item in items
    }
    changes: list[dict[str, object]] = []
    for row in _rows(_dict(subscription.get("items")).get("data")):
        identity = _identity(row)
        match = wanted.pop(identity, None) if identity is not None else None
        if match is None:
            changes.append({"id": row.get("id"), "deleted": True})
        elif row.get("quantity") != match.quantity:
            changes.append({"id": row.get("id"), "quantity": match.quantity})
    for item in wanted.values():
        changes.append({"price": prices[item.lookup_key].id, "quantity": item.quantity})
    return changes


def address_params(address: PostalAddress) -> dict[str, str]:
    fields = {
        "line1": address.line1,
        "city": address.city,
        "state": address.province,
        "postal_code": address.postal_code,
        "country": "CA",
    }
    if address.line2 is not None:
        fields["line2"] = address.line2
    return fields


def plan_customer(business_name: str, address: PostalAddress) -> dict[str, object]:
    """The customer configuration a plan bills through, taxed at the business's own address."""
    return {
        "capabilities": {"automatic_indirect_tax": {"requested": True}},
        # Stripe Tax places a customer by its shipping address before its owner's identity address
        "shipping": {"name": business_name, "address": address_params(address)},
    }


# a subscription in these states bills or is about to, so a second one would bill twice
_PAYING = ("active", "trialing", "past_due", "incomplete")
_ANSWERABLE = ("needs_response", "warning_needs_response", "under_review", "warning_under_review")
# a client's manage page waits on this read, so a slow Stripe reads as unknown rather than hang it
_STATUS_WAIT_S = 3.0
# a key moves to a new price only through stripe_setup, and the API restarts after it
_PLAN_PRICES: dict[str, PlanPriceRef] = {}


class WebhookVerificationError(Exception):
    """A webhook payload's signature could not be verified."""


class WebhookVersionError(Exception):
    """A webhook payload was rendered at an API version the handlers do not parse."""


StripeResource = Literal[
    "payment_intent",
    "charge",
    "refund",
    "dispute",
    "payout",
    "invoice",
    "subscription",
    "setup_intent",
    "mandate",
    "payment_method",
]


class StripeTransaction(BaseModel):
    model_config = ConfigDict(strict=True)

    id: str
    amount: int
    fee: int
    net: int
    currency: str
    type: str
    source: str | None
    created: int


@dataclass(frozen=True)
class PayoutPage:
    payouts: list[dict[str, object]]
    next_cursor: str | None


@dataclass(frozen=True)
class TransactionPage:
    transactions: list[StripeTransaction]
    next_cursor: str | None


@dataclass(frozen=True)
class MissedEvent:
    """An event Stripe could not deliver; replay re-fetches its object at the pinned version."""

    id: str
    type: str
    account: str | None
    created: datetime
    object_type: str
    object_id: str


class PaymentGateway(Protocol):
    async def create_connected_account(
        self,
        *,
        business_name: str,
        email: str | None,
        url: str | None = None,
        configurations: tuple[AccountConfiguration, ...],
        address: PostalAddress | None = None,
        idempotency_key: str | None = None,
    ) -> str: ...
    async def add_merchant_configuration(
        self, account_id: str, *, business_name: str, email: str | None
    ) -> None:
        """Let an account that only pays us take payments too; repeating it changes nothing."""
        ...

    async def set_plan_address(
        self, account_id: str, *, business_name: str, address: PostalAddress
    ) -> None:
        """Let an account pay for its plan, taxed at this address; repeating it changes nothing."""
        ...

    async def update_account_url(self, account_id: str, *, url: str) -> None:
        """Point the account's business website at the business's public page."""
        ...

    async def create_plan_checkout(
        self,
        account_id: str,
        *,
        items: Sequence[PlanItem],
        business_id: str,
        trial_end: datetime | None,
        success_url: str,
        cancel_url: str,
        attempt: str,
    ) -> str:
        """A hosted Checkout Session that starts the plan subscription; returns its URL."""
        ...

    async def close_plan_checkouts(self, account_id: str, *, keep: str) -> PlanSubscription | None:
        """Expire the account's open plan Checkouts but `keep`'s; returns one that already pays."""
        ...

    async def paid_plan_subscription(self, account_id: str) -> PlanSubscription | None:
        """The subscription a completed plan Checkout started for the account, while it bills."""
        ...

    async def cancel_plan_subscription(self, subscription_id: str) -> None: ...
    async def refund_plan_subscription(self, subscription_id: str) -> int: ...
    async def create_portal_session(self, account_id: str, *, return_url: str) -> str: ...
    async def get_plan_subscription(self, subscription_id: str) -> PlanSubscription: ...
    async def set_plan_items(
        self, subscription_id: str, *, items: Sequence[PlanItem], idempotency_key: str
    ) -> PlanSubscription:
        """Swap the plan price and set the seat quantity, prorating the difference."""
        ...

    async def create_account_session(self, account_id: str, component: ConnectComponent) -> str: ...

    async def register_payment_domains(self, account_id: str, domains: Sequence[str]) -> None:
        """Register and enable the hosts where Elements shows wallets for the account's charges."""
        ...

    async def get_account(self, account_id: str) -> ConnectAccount: ...
    def verify_webhook(self, payload: bytes, signature: str) -> GatewayEvent: ...

    async def balance_transactions(
        self,
        account_id: str,
        *,
        since: int | None = None,
        source: str | None = None,
        kind: str | None = None,
    ) -> list[dict[str, object]]:
        """Newest first, filtered by `created`, `source` (its primary rows only) and `type`."""
        ...

    async def list_payouts(self, account_id: str, after: str | None = None) -> PayoutPage: ...

    async def payout_transactions(
        self, account_id: str, payout_id: str, after: str | None
    ) -> TransactionPage: ...

    async def retrieve(
        self, account_id: str | None, resource: StripeResource, identity: str
    ) -> dict[str, object]: ...

    async def undelivered_events(
        self, account_id: str | None, *, since: datetime, limit: int
    ) -> list[MissedEvent]: ...

    async def create_customer(self, account_id: str, *, name: str, idempotency_key: str) -> str: ...

    async def update_customer(self, account_id: str, customer_id: str, *, name: str) -> None: ...

    async def create_setup_intent(self, account_id: str, *, customer_id: str) -> SetupIntentResult:
        """Save a card for later off-session use, without charging now."""
        ...

    async def create_pad_setup_intent(
        self,
        account_id: str,
        *,
        customer_id: str,
        idempotency_key: str,
        email: str | None = None,
    ) -> SetupIntentResult:
        """Save a Canadian pre-authorized debit (ACSS) mandate for later off-session pulls."""
        ...

    async def ensure_pad_capability(self, account_id: str) -> None: ...

    async def get_setup_intent(self, account_id: str, setup_intent_id: str) -> SetupIntentState: ...
    async def get_mandate(self, account_id: str, mandate_id: str) -> MandateState: ...

    async def create_price(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        interval_count: int,
        frequency: Frequency,
        product_name: str,
    ) -> str:
        """A recurring Price for a subscription item; returns the price id."""
        ...

    async def get_price(self, account_id: str, price_id: str) -> PriceTerms | None:
        """The price's terms, or None when Stripe no longer has it."""
        ...

    async def create_subscription(
        self,
        account_id: str,
        *,
        customer_id: str,
        price_id: str,
        payment_method_id: str,
        metadata: dict[str, str],
        application_fee_percent: float,
        idempotency_key: str | None = None,
        card: bool = True,
    ) -> SubscriptionResult: ...
    async def cancel_subscription(
        self, account_id: str, *, subscription_id: str, at_period_end: bool = False
    ) -> None: ...

    async def keep_subscription(self, account_id: str, *, subscription_id: str) -> None:
        """Undo a cancel at period end, so the subscription renews again."""
        ...

    async def change_subscription_payment_method(
        self,
        account_id: str,
        *,
        subscription_id: str,
        payment_method_id: str,
        application_fee_percent: float,
    ) -> bool:
        """Bill a subscription's next periods to another saved method; False if Stripe lacks it."""
        ...

    async def create_payment_intent(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        customer_id: str | None,
        application_fee_cents: int,
        metadata: dict[str, str],
        idempotency_key: str,
        payment_method: str | None = None,
        mandate: str | None = None,
        card_only: bool = False,
    ) -> PaymentIntentResult:
        """A `mandate` charges a saved PAD account under it; `card_only` suits a card staff type."""
        ...

    async def cancel_payment_intent(self, account_id: str, *, payment_intent_id: str) -> None:
        """Cancel an unconfirmed intent; Conflict when it already went through."""
        ...

    async def payment_intent_status(self, account_id: str, payment_intent_id: str) -> str | None:
        """The intent's status at Stripe, or None when Stripe can't be read right now."""
        ...

    async def refund(
        self,
        account_id: str,
        *,
        payment_intent_id: str,
        amount_cents: int,
        idempotency_key: str,
        refund_application_fee: bool = False,
    ) -> RefundResult: ...
    async def submit_dispute_evidence(
        self,
        account_id: str,
        *,
        payment_intent_id: str,
        evidence: DisputeEvidence,
        idempotency_key: str,
    ) -> None:
        """Submit the evidence on the charge's open dispute or inquiry to the bank."""
        ...

    async def get_payment_fees(
        self, account_id: str, *, payment_intent_id: str
    ) -> ChargeFees | None:
        """Stripe's processing fee + our application fee off the charge's balance transaction."""
        ...

    async def invoice_for_payment(
        self, account_id: str, intent_id: str
    ) -> dict[str, object] | None: ...

    async def get_invoice_payment(self, account_id: str, *, invoice_id: str) -> InvoicePaid | None:
        """The PaymentIntent that paid a subscription invoice (no longer on the invoice itself)."""
        ...

    async def get_balance(self, account_id: str, *, currency: str) -> AccountBalance: ...

    async def get_balance_cents(self, account_id: str, *, currency: str) -> int: ...

    async def detach_payment_method(self, account_id: str, *, payment_method_id: str) -> None:
        """Detach a saved card from its Customer so it can no longer be charged."""
        ...

    async def create_connection_token(self, account_id: str, *, location_id: str) -> str:
        """A short-lived secret the Terminal SDK exchanges to connect a reader at the Location."""
        ...

    async def delete_terminal_location(self, account_id: str, *, location_id: str) -> None: ...

    async def create_terminal_location(
        self, account_id: str, *, display_name: str, address: PostalAddress
    ) -> str:
        """A Terminal Location at a Canadian street address for the reader; returns its id."""
        ...

    async def create_terminal_payment_intent(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        application_fee_cents: int,
        metadata: dict[str, str],
        idempotency_key: str,
        customer_id: str | None = None,
    ) -> PaymentIntentResult:
        """A card_present PaymentIntent; the reader confirms, the webhook settles."""
        ...


def _merchant_configuration(
    business_name: str, email: str | None
) -> AccountCreateParamsConfigurationMerchant:
    # prefill what we already have; Stripe collects the rest in embedded onboarding
    merchant: AccountCreateParamsConfigurationMerchant = {
        "capabilities": {
            "card_payments": {"requested": True},
            "link_payments": {"requested": True},
        }
    }
    descriptor = payment_descriptor(business_name)
    if descriptor is not None:
        prefix = descriptor[:10].rstrip()
        merchant["statement_descriptor"] = (
            {"descriptor": descriptor, "prefix": prefix}
            if re.search("[A-Z]", prefix)
            else {"descriptor": descriptor}
        )
    if email is not None:
        merchant["support"] = {"email": email}
    return merchant


def _keyed[**P, R](
    method: Callable[Concatenate["StripeGateway", P], Coroutine[object, object, R]],
) -> Callable[Concatenate["StripeGateway", P], CoroutineType[object, object, R]]:
    async def call(self: "StripeGateway", /, *args: P.args, **kwargs: P.kwargs) -> R:
        if not self.configured:
            raise PaymentsNotConfigured("card payments are not set up on this server")
        return await method(self, *args, **kwargs)

    return call


@cache
def stripe_http_client() -> stripe.HTTPXClient:
    return stripe.HTTPXClient(timeout=10.0)


@cache
def _stripe_client(secret_key: str, api_base: str) -> stripe.StripeClient:
    return stripe.StripeClient(
        secret_key,
        stripe_version=STRIPE_API_VERSION,
        base_addresses={"api": api_base},
        http_client=stripe_http_client(),
        max_network_retries=0,
    )


async def close_stripe_client() -> None:
    if stripe_http_client.cache_info().currsize:
        await stripe_http_client().close_async()
    _stripe_client.cache_clear()
    stripe_http_client.cache_clear()
    stripe.default_http_client = None


class StripeGateway:
    def __init__(
        self,
        secret_key: str,
        webhook_secret: str,
        country: str,
        thin_webhook_secret: str = "",
        platform_webhook_secret: str = "",
        portal_configuration: str = "",
        api_base: str = "",
    ) -> None:
        self.configured = bool(secret_key)
        stripe.api_key = secret_key
        if api_base:
            stripe.api_base = api_base
        stripe.api_version = STRIPE_API_VERSION
        stripe.default_http_client = stripe_http_client()
        stripe.max_network_retries = 0
        self.client = _stripe_client(secret_key, stripe.api_base)
        self._webhook_secret = webhook_secret
        self._thin_webhook_secret = thin_webhook_secret
        self._platform_webhook_secret = platform_webhook_secret
        self._portal_configuration = portal_configuration
        self._country = country

    @_keyed
    async def create_connected_account(
        self,
        *,
        business_name: str,
        email: str | None,
        url: str | None = None,
        configurations: tuple[AccountConfiguration, ...],
        address: PostalAddress | None = None,
        idempotency_key: str | None = None,
    ) -> str:
        defaults: AccountCreateParamsDefaults = {
            "currency": SETTLEMENT_CURRENCY,
            "locales": ["en-CA"],
        }
        if url is not None:
            defaults["profile"] = {"business_url": url}
        configuration: AccountCreateParamsConfiguration = {}
        if "merchant" in configurations:
            configuration["merchant"] = _merchant_configuration(business_name, email)
            defaults["responsibilities"] = RESPONSIBILITIES
        identity: dict[str, object] = {"country": self._country.lower()}
        if "customer" in configurations:
            if address is None:
                raise ValueError("a paying account needs its address for sales tax")
            configuration["customer"] = cast(
                AccountCreateParamsConfigurationCustomer, plan_customer(business_name, address)
            )
        params: AccountCreateParams = {
            "display_name": business_name,
            "identity": cast(AccountCreateParamsIdentity, identity),
            "configuration": configuration,
            "defaults": defaults,
            "include": ["configuration.merchant", "requirements"],
        }
        # Stripe takes the dashboard and responsibilities only on an account that can be a merchant
        if "merchant" in configurations:
            params["dashboard"] = "none"
        if email is not None:
            params["contact_email"] = email
        account = await self.client.v2.core.accounts.create_async(
            params, {"idempotency_key": idempotency_key} if idempotency_key else None
        )
        return str(account.id)

    @_keyed
    async def add_merchant_configuration(
        self, account_id: str, *, business_name: str, email: str | None
    ) -> None:
        merchant = cast(
            AccountUpdateParamsConfigurationMerchant, _merchant_configuration(business_name, email)
        )
        params: AccountUpdateParams = {
            "configuration": {"merchant": merchant},
            "dashboard": "none",
            "defaults": {"responsibilities": RESPONSIBILITIES},
            "include": ["configuration.merchant"],
        }
        await self.client.v2.core.accounts.update_async(account_id, params)

    @_keyed
    async def set_plan_address(
        self, account_id: str, *, business_name: str, address: PostalAddress
    ) -> None:
        body = {"configuration": {"customer": plan_customer(business_name, address)}}
        await self.client.v2.core.accounts.update_async(account_id, cast(AccountUpdateParams, body))

    @_keyed
    async def update_account_url(self, account_id: str, *, url: str) -> None:
        body = {"defaults": {"profile": {"business_url": url}}}
        await self.client.v2.core.accounts.update_async(account_id, cast(AccountUpdateParams, body))

    async def _prices(self, keys: Sequence[str]) -> dict[str, PlanPriceRef]:
        missing = [key for key in keys if key not in _PLAN_PRICES]
        if missing:
            prices = await stripe.Price.list_async(lookup_keys=missing, active=True)
            for price in prices.data:
                product = price.product if isinstance(price.product, str) else price.product.id
                if price.lookup_key is not None and price.recurring is not None:
                    _PLAN_PRICES[price.lookup_key] = PlanPriceRef(
                        price.id, product, price.recurring.interval
                    )
        unknown = [key for key in keys if key not in _PLAN_PRICES]
        if unknown:
            raise PaymentsNotConfigured(
                f"no active Stripe price has the lookup key {', '.join(unknown)}; "
                "run scripts.stripe_setup"
            )
        return {key: _PLAN_PRICES[key] for key in keys}

    @_keyed
    async def create_plan_checkout(
        self,
        account_id: str,
        *,
        items: Sequence[PlanItem],
        business_id: str,
        trial_end: datetime | None,
        success_url: str,
        cancel_url: str,
        attempt: str,
    ) -> str:
        prices = await self._prices([item.lookup_key for item in items])
        subscription: SessionCreateParamsSubscriptionData = {
            # flexible billing lets a yearly plan carry a monthly seat item
            "billing_mode": {"type": "flexible"},
            "metadata": {"business_id": business_id},
        }
        if trial_end is not None:
            subscription["trial_end"] = int(trial_end.timestamp())
        session = await stripe.checkout.Session.create_async(
            mode="subscription",
            customer_account=account_id,
            line_items=[
                {"price": prices[item.lookup_key].id, "quantity": item.quantity} for item in items
            ],
            subscription_data=subscription,
            automatic_tax={"enabled": True},
            # plans are sold in CAD wherever the owner opens Checkout
            adaptive_pricing={"enabled": False},
            client_reference_id=business_id,
            metadata={"business_id": business_id, "attempt": attempt},
            success_url=success_url,
            cancel_url=cancel_url,
            idempotency_key=f"plan-checkout:{business_id}:{attempt}",
        )
        if session.url is None:
            raise ValueError(f"checkout session {session.id} has no url")
        return session.url

    @_keyed
    async def close_plan_checkouts(self, account_id: str, *, keep: str) -> PlanSubscription | None:
        opened = await stripe.checkout.Session.list_async(
            customer_account=account_id, status="open", limit=100
        )
        for session in opened.data:
            attempt = _dict(session.to_dict().get("metadata")).get("attempt")
            if session.mode == "subscription" and attempt != keep:
                await stripe.checkout.Session.expire_async(session.id)
        return await self.paid_plan_subscription(account_id)

    @_keyed
    async def paid_plan_subscription(self, account_id: str) -> PlanSubscription | None:
        done = await stripe.checkout.Session.list_async(
            customer_account=account_id, status="complete", limit=10
        )
        for session in done.data:
            sub = session.subscription
            sub_id = sub if isinstance(sub, str) else sub.id if sub is not None else None
            if sub_id is None:
                continue
            current = await stripe.Subscription.retrieve_async(sub_id)
            if current.status in _PAYING:
                return plan_subscription_from(current.to_dict())
        return None

    @_keyed
    async def cancel_plan_subscription(self, subscription_id: str) -> None:
        await stripe.Subscription.cancel_async(subscription_id)

    @_keyed
    async def refund_plan_subscription(self, subscription_id: str) -> int:
        refunded = 0
        invoices = await stripe.Invoice.list_async(
            subscription=subscription_id, status="paid", limit=100
        )
        for invoice in invoices.data:
            payments = await stripe.InvoicePayment.list_async(
                invoice=invoice.id, status="paid", limit=100
            )
            for payment in payments.data:
                # present only on a payment_intent payment, and possibly expanded
                intent = payment.payment.to_dict().get("payment_intent")
                intent_id = intent if isinstance(intent, str) else _dict(intent).get("id")
                if not isinstance(intent_id, str):
                    continue
                refund = await stripe.Refund.create_async(
                    payment_intent=intent_id, idempotency_key=f"plan-duplicate:{intent_id}"
                )
                refunded += refund.amount
        return refunded

    @_keyed
    async def create_portal_session(self, account_id: str, *, return_url: str) -> str:
        if not self._portal_configuration:
            raise PaymentsNotConfigured("STRIPE_PORTAL_CONFIGURATION is not set")
        session = await stripe.billing_portal.Session.create_async(
            customer_account=account_id,
            configuration=self._portal_configuration,
            return_url=return_url,
        )
        return str(session.url)

    @_keyed
    async def get_plan_subscription(self, subscription_id: str) -> PlanSubscription:
        sub = await stripe.Subscription.retrieve_async(subscription_id)
        return plan_subscription_from(sub.to_dict())

    @_keyed
    async def set_plan_items(
        self, subscription_id: str, *, items: Sequence[PlanItem], idempotency_key: str
    ) -> PlanSubscription:
        sub = await stripe.Subscription.retrieve_async(subscription_id)
        prices = await self._prices([item.lookup_key for item in items])
        changes = plan_item_changes(sub.to_dict(), items, prices)
        if not changes:
            return plan_subscription_from(sub.to_dict())
        # the body comes from a fresh read, so a reused key must not replay a different change
        digest = hashlib.sha256(json.dumps(changes, sort_keys=True).encode()).hexdigest()[:16]
        updated = await stripe.Subscription.modify_async(
            subscription_id,
            items=cast(list[SubscriptionModifyParamsItem], changes),
            proration_behavior="create_prorations",
            idempotency_key=f"{idempotency_key}:{digest}",
        )
        return plan_subscription_from(updated.to_dict())

    @_keyed
    async def create_account_session(self, account_id: str, component: ConnectComponent) -> str:
        components: AccountSessionCreateParamsComponents = {}
        # Stripe collects requirements, so its user authentication stays on
        account_features: AccountSessionCreateParamsComponentsAccountManagementFeatures = {
            "external_account_collection": True,
            "disable_stripe_user_authentication": False,
        }
        if component == "onboarding":
            components["account_onboarding"] = {"enabled": True, "features": account_features}
        elif component == "account":
            components["account_management"] = {"enabled": True, "features": account_features}
            components["account_onboarding"] = {"enabled": True, "features": account_features}
        elif component == "notices":
            components["notification_banner"] = {"enabled": True, "features": account_features}
        elif component == "payments":
            components["payments"] = {
                "enabled": True,
                "features": {
                    "dispute_management": True,
                    "refund_management": False,
                    "capture_payments": False,
                },
            }
        else:
            components["payouts"] = {
                "enabled": True,
                "features": {
                    "edit_payout_schedule": True,
                    "instant_payouts": False,
                    "standard_payouts": True,
                    "external_account_collection": False,
                },
            }
        session = await stripe.AccountSession.create_async(
            account=account_id, components=components
        )
        return str(session.client_secret)

    @_keyed
    async def register_payment_domains(self, account_id: str, domains: Sequence[str]) -> None:
        found = await stripe.PaymentMethodDomain.list_async(limit=100, stripe_account=account_id)
        current = {str(d.domain_name): d async for d in found.auto_paging_iter()}
        for domain in domains:
            existing = current.get(domain)
            if existing is None:
                await stripe.PaymentMethodDomain.create_async(
                    domain_name=domain, enabled=True, stripe_account=account_id
                )
            elif not existing.enabled:
                await stripe.PaymentMethodDomain.modify_async(
                    str(existing.id), enabled=True, stripe_account=account_id
                )

    @_keyed
    async def get_account(self, account_id: str) -> ConnectAccount:
        account = await self.client.v2.core.accounts.retrieve_async(
            account_id, {"include": ["configuration.merchant", "requirements"]}
        )
        banks: list[dict[str, object]] | None
        try:
            listed = await stripe.Account.list_external_accounts_async(
                account_id, object="bank_account", limit=100
            )
            banks = [cast(dict[str, object], bank.to_dict()) for bank in listed.data]
        except stripe.StripeError:
            banks = None  # the account still reads; the bank flags keep their last mirrored value
        return account_status_from(str(account.id), account.to_dict(), banks)

    @_keyed
    async def balance_transactions(
        self,
        account_id: str,
        *,
        since: int | None = None,
        source: str | None = None,
        kind: str | None = None,
    ) -> list[dict[str, object]]:
        params: BalanceTransactionListParams = {"stripe_account": account_id, "limit": 100}
        if since is not None:
            params["created"] = {"gte": since}
        if source is not None:
            params["source"] = source
        if kind is not None:
            params["type"] = kind
        result = await stripe.BalanceTransaction.list_async(**params)
        return [cast(dict[str, object], row.to_dict()) async for row in result.auto_paging_iter()]

    @_keyed
    async def list_payouts(self, account_id: str, after: str | None = None) -> PayoutPage:
        params: PayoutListParams = {"stripe_account": account_id, "limit": 24}
        if after is not None:
            params["starting_after"] = after
        try:
            result = await stripe.Payout.list_async(**params)
        except stripe.InvalidRequestError as exc:
            raise Conflict("payout history unavailable for this cursor") from exc
        return PayoutPage(
            [cast(dict[str, object], row.to_dict()) for row in result.data],
            str(result.data[-1].id) if result.has_more and result.data else None,
        )

    @_keyed
    async def payout_transactions(
        self, account_id: str, payout_id: str, after: str | None
    ) -> TransactionPage:
        params: BalanceTransactionListParams = {
            "stripe_account": account_id,
            "payout": payout_id,
            "limit": 24,
        }
        if after is not None:
            params["starting_after"] = after
        try:
            result = await stripe.BalanceTransaction.list_async(**params)
        except stripe.InvalidRequestError as exc:
            raise Conflict("payout transactions unavailable for this cursor") from exc
        try:
            rows = [StripeTransaction.model_validate(row.to_dict()) for row in result.data]
        except ValidationError as exc:
            raise AppError(
                "invalid payout transactions", status_code=502, code="provider_unavailable"
            ) from exc
        return TransactionPage(rows, rows[-1].id if result.has_more and rows else None)

    @_keyed
    async def retrieve(
        self, account_id: str | None, resource: StripeResource, identity: str
    ) -> dict[str, object]:
        for delay in LOCK_RETRY_DELAYS:
            try:
                return await self._retrieve(account_id, resource, identity)
            except stripe.RateLimitError as exc:
                if stripe_code(exc) != "lock_timeout":
                    raise
            await asyncio.sleep(delay)
        return await self._retrieve(account_id, resource, identity)

    async def _retrieve(
        self, account_id: str | None, resource: StripeResource, identity: str
    ) -> dict[str, object]:
        match resource:
            case "subscription":
                value = await stripe.Subscription.retrieve_async(
                    identity, stripe_account=account_id
                )
            case "payment_intent":
                value = await stripe.PaymentIntent.retrieve_async(
                    identity, stripe_account=account_id
                )
            case "charge":
                value = await stripe.Charge.retrieve_async(identity, stripe_account=account_id)
            case "refund":
                value = await stripe.Refund.retrieve_async(identity, stripe_account=account_id)
            case "dispute":
                value = await stripe.Dispute.retrieve_async(identity, stripe_account=account_id)
            case "payout":
                try:
                    value = await stripe.Payout.retrieve_async(identity, stripe_account=account_id)
                except stripe.InvalidRequestError as exc:
                    if _missing(exc) or exc.param == "id":
                        raise NotFound("payout not found") from exc
                    raise
            case "invoice":
                value = await stripe.Invoice.retrieve_async(identity, stripe_account=account_id)
            case "setup_intent":
                value = await stripe.SetupIntent.retrieve_async(identity, stripe_account=account_id)
            case "mandate":
                value = await stripe.Mandate.retrieve_async(identity, stripe_account=account_id)
            case "payment_method":
                value = await stripe.PaymentMethod.retrieve_async(
                    identity, stripe_account=account_id
                )
        return cast(dict[str, object], value.to_dict())

    @_keyed
    async def undelivered_events(
        self, account_id: str | None, *, since: datetime, limit: int
    ) -> list[MissedEvent]:
        result = await stripe.Event.list_async(
            stripe_account=account_id,
            delivery_success=False,
            created={"gte": int(since.timestamp())},
            limit=min(limit, 100),
        )
        missed: list[MissedEvent] = []
        async for row in result.auto_paging_iter():
            obj = _dict(_dict(row.to_dict().get("data")).get("object"))
            kind, identity = obj.get("object"), obj.get("id")
            if isinstance(kind, str) and isinstance(identity, str):
                missed.append(
                    MissedEvent(
                        id=row.id,
                        type=row.type,
                        account=account_id,
                        created=datetime.fromtimestamp(row.created, tz=UTC),
                        object_type=kind,
                        object_id=identity,
                    )
                )
            if len(missed) >= limit:
                break
        return missed

    @_keyed
    async def create_customer(self, account_id: str, *, name: str, idempotency_key: str) -> str:
        params: CustomerCreateParams = {
            "stripe_account": account_id,
            "idempotency_key": idempotency_key,
        }
        customer = await stripe.Customer.create_async(**params)
        await stripe.Customer.modify_async(str(customer.id), stripe_account=account_id, name=name)
        return str(customer.id)

    @_keyed
    async def update_customer(self, account_id: str, customer_id: str, *, name: str) -> None:
        await stripe.Customer.modify_async(customer_id, stripe_account=account_id, name=name)

    @_keyed
    async def create_setup_intent(self, account_id: str, *, customer_id: str) -> SetupIntentResult:
        # "Add card" saves a card; other methods the merchant has on can't be charged off-session
        intent = await stripe.SetupIntent.create_async(
            customer=customer_id,
            usage="off_session",
            allowed_payment_method_types=["card"],
            stripe_account=account_id,
        )
        return SetupIntentResult(id=str(intent.id), client_secret=str(intent.client_secret))

    @_keyed
    async def create_pad_setup_intent(
        self,
        account_id: str,
        *,
        customer_id: str,
        idempotency_key: str,
        email: str | None = None,
    ) -> SetupIntentResult:
        if email is not None:
            await stripe.Customer.modify_async(customer_id, email=email, stripe_account=account_id)
        intent = await stripe.SetupIntent.create_async(
            customer=customer_id,
            usage="off_session",
            allowed_payment_method_types=["acss_debit"],
            payment_method_options={
                "acss_debit": {
                    "currency": "cad",
                    # a default_for mandate is the one Stripe bills memberships under unprompted
                    "mandate_options": {
                        "default_for": ["invoice", "subscription"],
                        "transaction_type": "personal",
                    },
                }
            },
            stripe_account=account_id,
            idempotency_key=idempotency_key,
        )
        # Stripe drops an allowed type the account cannot take instead of failing the request
        if "acss_debit" not in intent.payment_method_types:
            raise Conflict(
                "complete the Canadian pre-authorized debit requirements in payments setup"
            )
        return SetupIntentResult(id=str(intent.id), client_secret=str(intent.client_secret))

    @_keyed
    async def ensure_pad_capability(self, account_id: str) -> None:
        try:
            account = await self.client.v2.core.accounts.update_async(
                account_id,
                {
                    "configuration": {
                        "merchant": {"capabilities": {"acss_debit_payments": {"requested": True}}}
                    },
                    "include": ["configuration.merchant"],
                },
            )
        except stripe.InvalidRequestError as exc:
            raise Conflict(
                "enable Canadian pre-authorized debit on the platform "
                "and complete the business's payments setup",
                code="pad_unavailable",
            ) from exc
        if merchant_capability(account.to_dict(), "acss_debit_payments").get("status") != "active":
            raise Conflict(
                "complete the Canadian pre-authorized debit requirements in payments setup",
                code="pad_unavailable",
            )

    @_keyed
    async def get_setup_intent(self, account_id: str, setup_intent_id: str) -> SetupIntentState:
        intent = await stripe.SetupIntent.retrieve_async(
            setup_intent_id, expand=["payment_method"], stripe_account=account_id
        )
        pm = intent.payment_method
        mandate = intent.mandate
        action = intent.next_action
        verify = (
            action.verify_with_microdeposits
            if action is not None and action.type == "verify_with_microdeposits"
            else None
        )
        return SetupIntentState(
            id=str(intent.id),
            client_secret=str(intent.client_secret),
            status=str(intent.status),
            customer_id=intent.customer if isinstance(intent.customer, str) else None,
            payment_method={
                "id": pm.id,
                "type": pm.type,
                "customer": pm.customer,
                "acss_debit": {"last4": pm.acss_debit.last4, "bank_name": pm.acss_debit.bank_name}
                if pm.acss_debit is not None
                else {},
            }
            if isinstance(pm, stripe.PaymentMethod)
            else None,
            mandate_id=mandate if isinstance(mandate, str) else None,
            verification_url=verify.hosted_verification_url if verify is not None else None,
        )

    @_keyed
    async def get_mandate(self, account_id: str, mandate_id: str) -> MandateState:
        mandate = await stripe.Mandate.retrieve_async(mandate_id, stripe_account=account_id)
        return MandateState(
            id=str(mandate.id),
            status=str(mandate.status),
            payment_method_id=str(mandate.payment_method),
        )

    @_keyed
    async def create_price(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        interval_count: int,
        frequency: Frequency,
        product_name: str,
    ) -> str:
        price = await stripe.Price.create_async(
            unit_amount=amount_cents,
            currency=currency.lower(),
            recurring={"interval": frequency, "interval_count": interval_count},
            product_data={"name": product_name},
            stripe_account=account_id,
        )
        return str(price.id)

    @_keyed
    async def get_price(self, account_id: str, price_id: str) -> PriceTerms | None:
        try:
            price = await stripe.Price.retrieve_async(price_id, stripe_account=account_id)
        except stripe.InvalidRequestError as exc:
            if _missing(exc):
                return None
            raise
        recurring = price.recurring
        return PriceTerms(
            amount_cents=price.unit_amount or 0,
            currency=price.currency.upper(),
            interval_count=recurring.interval_count if recurring else 0,
            frequency=recurring.interval if recurring else "",
        )

    @_keyed
    async def create_subscription(
        self,
        account_id: str,
        *,
        customer_id: str,
        price_id: str,
        payment_method_id: str,
        metadata: dict[str, str],
        application_fee_percent: float,
        idempotency_key: str | None = None,
        card: bool = True,
    ) -> SubscriptionResult:
        try:
            # Stripe copies this onto every invoice, so each renewal knows how its price was taxed
            sub = await stripe.Subscription.create_async(
                customer=customer_id,
                items=[{"price": price_id}],
                default_payment_method=payment_method_id,
                metadata=metadata,
                application_fee_percent=application_fee_percent,
                # a card's first period is paid on the spot or nothing starts; a debit settles later
                payment_behavior="error_if_incomplete" if card else "allow_incomplete",
                stripe_account=account_id,
                idempotency_key=idempotency_key,
            )
        except stripe.CardError as exc:
            if exc.code == "subscription_payment_intent_requires_action":
                raise PaymentActionRequired("this card requires authentication") from exc
            raise CardDeclined("the card was declined") from exc
        return SubscriptionResult(
            id=str(sub.id),
            status=str(sub.status),
            current_period_end=datetime.fromtimestamp(_period_of(sub, "end"), tz=UTC),
        )

    @_keyed
    async def cancel_subscription(
        self, account_id: str, *, subscription_id: str, at_period_end: bool = False
    ) -> None:
        try:
            if at_period_end:
                await stripe.Subscription.modify_async(
                    subscription_id, cancel_at_period_end=True, stripe_account=account_id
                )
            else:
                await stripe.Subscription.cancel_async(subscription_id, stripe_account=account_id)
        except stripe.InvalidRequestError as exc:
            if _missing(exc):
                raise Conflict("this subscription is not on the business's Stripe account") from exc
            raise

    async def keep_subscription(self, account_id: str, *, subscription_id: str) -> None:
        try:
            await stripe.Subscription.modify_async(
                subscription_id, cancel_at_period_end=False, stripe_account=account_id
            )
        except stripe.InvalidRequestError as exc:  # missing, or already ended at Stripe
            raise Conflict("this subscription can't be kept renewing") from exc

    async def change_subscription_payment_method(
        self,
        account_id: str,
        *,
        subscription_id: str,
        payment_method_id: str,
        application_fee_percent: float,
    ) -> bool:
        try:
            await stripe.Subscription.modify_async(
                subscription_id,
                default_payment_method=payment_method_id,
                application_fee_percent=application_fee_percent,
                stripe_account=account_id,
            )
        except stripe.InvalidRequestError as exc:
            # only a gone subscription; a gone method must not look like a move that worked
            if _missing(exc) and exc.param != "default_payment_method":
                return False
            raise
        return True

    @_keyed
    async def create_payment_intent(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        customer_id: str | None,
        application_fee_cents: int,
        metadata: dict[str, str],
        idempotency_key: str,
        payment_method: str | None = None,
        mandate: str | None = None,
        card_only: bool = False,
    ) -> PaymentIntentResult:
        # a saved payment_method → charge it off-session now; else return a client_secret to confirm
        params: PaymentIntentCreateParams = {
            "amount": amount_cents,
            "currency": currency.lower(),
            "application_fee_amount": application_fee_cents,
            "metadata": metadata,
            "stripe_account": account_id,
            "idempotency_key": idempotency_key,
        }
        if payment_method:
            params.update(payment_method=payment_method, confirm=True, off_session=True)
        if mandate is not None:
            params.update(allowed_payment_method_types=["acss_debit"], mandate=mandate)
        elif card_only:
            params.update(allowed_payment_method_types=["card"])
        if customer_id is not None:  # a walk-in sale has no Customer
            params["customer"] = customer_id
        try:
            intent = await stripe.PaymentIntent.create_async(**params)
        except stripe.CardError as exc:  # off-session decline / 3DS → a 402 the client can act on
            if exc.code == "authentication_required":
                raise PaymentActionRequired("this card requires authentication") from exc
            raise CardDeclined("the card was declined") from exc
        except stripe.InvalidRequestError as exc:
            if _missing(exc) and exc.param in ("payment_method", "customer"):
                raise Conflict(
                    "the saved payment method is not on the business's Stripe account"
                ) from exc
            raise
        return PaymentIntentResult(id=str(intent.id), client_secret=str(intent.client_secret))

    @_keyed
    async def cancel_payment_intent(self, account_id: str, *, payment_intent_id: str) -> None:
        try:
            await self._cancel_intent(account_id, payment_intent_id)
        except stripe.StripeError as exc:
            # a timeout, rate limit or revoked account: the jobs that cancel skip this one and go on
            raise AppError(
                "the payment provider couldn't cancel this payment",
                code="payment_provider_error",
                status_code=502,
            ) from exc

    async def payment_intent_status(self, account_id: str, payment_intent_id: str) -> str | None:
        if not self.configured:
            return None
        try:
            async with asyncio.timeout(_STATUS_WAIT_S):
                intent = await stripe.PaymentIntent.retrieve_async(
                    payment_intent_id, stripe_account=account_id
                )
        except (stripe.StripeError, TimeoutError):
            return None
        return intent.status

    async def _cancel_intent(self, account_id: str, payment_intent_id: str) -> None:
        try:
            await stripe.PaymentIntent.cancel_async(payment_intent_id, stripe_account=account_id)
        except stripe.InvalidRequestError as exc:
            try:
                intent = await stripe.PaymentIntent.retrieve_async(
                    payment_intent_id, stripe_account=account_id
                )
            except stripe.InvalidRequestError:
                raise Conflict("this payment can't be canceled") from exc
            if intent.status == "canceled":  # canceled before, by us or from Stripe's side
                return
            # processing or succeeded: it can't be undone
            raise Conflict(
                "this invoice already has a payment in progress", code="payment_in_progress"
            ) from exc

    @_keyed
    async def refund(
        self,
        account_id: str,
        *,
        payment_intent_id: str,
        amount_cents: int,
        idempotency_key: str,
        refund_application_fee: bool = False,
    ) -> RefundResult:
        try:
            refund = await stripe.Refund.create_async(
                payment_intent=payment_intent_id,
                amount=amount_cents,
                refund_application_fee=refund_application_fee,
                stripe_account=account_id,
                idempotency_key=idempotency_key,
            )
        except stripe.InvalidRequestError as exc:
            if _missing(exc):
                raise Conflict("this payment is not on the business's Stripe account") from exc
            raise
        return RefundResult(id=str(refund.id), status=str(refund.status))

    @_keyed
    async def submit_dispute_evidence(
        self,
        account_id: str,
        *,
        payment_intent_id: str,
        evidence: DisputeEvidence,
        idempotency_key: str,
    ) -> None:
        found = await stripe.Dispute.list_async(
            payment_intent=payment_intent_id, limit=10, stripe_account=account_id
        )
        # an answered case stays a candidate so a retry with the same key replays Stripe's success
        dispute = next((d for d in found.data if str(d.status) in _ANSWERABLE), None)
        if dispute is None:
            raise Conflict("the dispute no longer takes evidence", code="dispute_closed")
        fields: DisputeModifyParamsEvidence = {"uncategorized_text": evidence.summary}
        if evidence.customer_name is not None:
            fields["customer_name"] = evidence.customer_name
        try:
            await stripe.Dispute.modify_async(
                str(dispute.id),
                evidence=fields,
                submit=True,
                stripe_account=account_id,
                idempotency_key=idempotency_key,
            )
        except stripe.InvalidRequestError as exc:
            raise Conflict("the dispute no longer takes evidence", code="dispute_closed") from exc

    @_keyed
    async def detach_payment_method(self, account_id: str, *, payment_method_id: str) -> None:
        try:
            await stripe.PaymentMethod.detach_async(payment_method_id, stripe_account=account_id)
        except stripe.InvalidRequestError as exc:
            # Stripe refuses, with no code, to detach a method it already detached
            try:
                method = await stripe.PaymentMethod.retrieve_async(
                    payment_method_id, stripe_account=account_id
                )
            except stripe.InvalidRequestError as missing:
                if _missing(missing):
                    return
                raise exc from missing
            if method.customer is not None:
                raise

    @_keyed
    async def get_payment_fees(
        self, account_id: str, *, payment_intent_id: str
    ) -> ChargeFees | None:
        intent = await stripe.PaymentIntent.retrieve_async(
            payment_intent_id,
            expand=["latest_charge.balance_transaction"],
            stripe_account=account_id,
        )
        charge = getattr(intent, "latest_charge", None)
        if isinstance(charge, str):
            charge = await stripe.Charge.retrieve_async(
                charge, expand=["balance_transaction"], stripe_account=account_id
            )
        txn = getattr(charge, "balance_transaction", None) if charge else None
        if isinstance(txn, str):
            txn = await stripe.BalanceTransaction.retrieve_async(txn, stripe_account=account_id)
        if not txn:  # the balance transaction lands shortly after the charge; retry then
            return None
        details = [(str(d.type), int(d.amount)) for d in txn.fee_details]
        return ChargeFees(
            processing_fee_cents=sum(a for t, a in details if t != "application_fee"),
            application_fee_cents=sum(a for t, a in details if t == "application_fee"),
            available_at=datetime.fromtimestamp(int(txn.available_on), tz=UTC),
        )

    @_keyed
    async def invoice_for_payment(
        self, account_id: str, intent_id: str
    ) -> dict[str, object] | None:
        payments = await stripe.InvoicePayment.list_async(
            stripe_account=account_id,
            payment={"type": "payment_intent", "payment_intent": intent_id},
            status="paid",
            limit=100,
        )
        async for payment in payments.auto_paging_iter():
            invoice_id = payment.invoice if isinstance(payment.invoice, str) else payment.invoice.id
            return await self.retrieve(account_id, "invoice", invoice_id)
        return None

    @_keyed
    async def get_invoice_payment(self, account_id: str, *, invoice_id: str) -> InvoicePaid | None:
        payments = await stripe.InvoicePayment.list_async(
            invoice=invoice_id, stripe_account=account_id
        )
        for row in payments.data:
            intent = row.payment.payment_intent if row.status == "paid" else None
            if intent is not None:
                return InvoicePaid(
                    intent if isinstance(intent, str) else str(intent.id), row.amount_paid or 0
                )
        return None

    @_keyed
    async def get_balance(self, account_id: str, *, currency: str) -> AccountBalance:
        balance = await stripe.Balance.retrieve_async(stripe_account=account_id)
        return AccountBalance(
            sum(
                int(f["amount"])
                for f in balance["available"]
                if str(f["currency"]) == currency.lower()
            ),
            sum(
                int(f["amount"])
                for f in balance["pending"]
                if str(f["currency"]) == currency.lower()
            ),
        )

    async def get_balance_cents(self, account_id: str, *, currency: str) -> int:
        balance = await self.get_balance(account_id, currency=currency)
        return balance.available_cents + balance.pending_cents

    @_keyed
    async def create_connection_token(self, account_id: str, *, location_id: str) -> str:
        token = await stripe.terminal.ConnectionToken.create_async(
            location=location_id, stripe_account=account_id
        )
        return str(token.secret)

    @_keyed
    async def delete_terminal_location(self, account_id: str, *, location_id: str) -> None:
        await stripe.terminal.Location.delete_async(location_id, stripe_account=account_id)

    @_keyed
    async def create_terminal_location(
        self, account_id: str, *, display_name: str, address: PostalAddress
    ) -> str:
        fields: LocationCreateParamsAddress = {
            "line1": address.line1,
            "city": address.city,
            "state": address.province,
            "postal_code": address.postal_code,
            "country": "CA",
        }
        if address.line2 is not None:
            fields["line2"] = address.line2
        location = await stripe.terminal.Location.create_async(
            display_name=display_name, address=fields, stripe_account=account_id
        )
        return str(location.id)

    @_keyed
    async def create_terminal_payment_intent(
        self,
        account_id: str,
        *,
        amount_cents: int,
        currency: str,
        application_fee_cents: int,
        metadata: dict[str, str],
        idempotency_key: str,
        customer_id: str | None = None,
    ) -> PaymentIntentResult:
        params: PaymentIntentCreateParams = {
            "amount": amount_cents,
            "currency": currency.lower(),
            "allowed_payment_method_types": ["card_present"],
            "application_fee_amount": application_fee_cents,
            "metadata": metadata,
            "stripe_account": account_id,
            "idempotency_key": idempotency_key,
        }
        if customer_id is not None:
            params["customer"] = customer_id
        intent = await stripe.PaymentIntent.create_async(**params)
        if "card_present" not in intent.payment_method_types:
            raise Conflict("complete payments setup before taking in-person card payments")
        return PaymentIntentResult(id=str(intent.id), client_secret=str(intent.client_secret))

    def verify_webhook(self, payload: bytes, signature: str) -> GatewayEvent:
        try:
            event = json.loads(payload)
        except ValueError as exc:
            raise WebhookVerificationError("the payload is not JSON") from exc
        if not isinstance(event, dict):
            raise WebhookVerificationError("the payload is not an event")
        # the Connect endpoint, the platform endpoint and the thin destination each have a secret
        if event.get("object") == THIN_EVENT:
            secret = self._thin_webhook_secret
        elif event.get("account"):
            secret = self._webhook_secret
        else:
            secret = self._platform_webhook_secret
        if not secret:
            raise WebhookVerificationError("no signing secret is configured for this event")
        try:
            stripe.WebhookSignature.verify_header(
                payload.decode(), signature, secret, stripe.Webhook.DEFAULT_TOLERANCE
            )
        except Exception as exc:
            raise WebhookVerificationError(str(exc)) from exc
        return event_from(cast(dict[str, object], event))


def period_timestamp(sub: dict[str, object], edge: str) -> int | None:
    """A subscription's current period edge: on its first item since the basil API version."""
    items = sub.get("items")
    rows = items.get("data") if isinstance(items, dict) else None
    first = rows[0] if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    ts = first.get(f"current_period_{edge}", sub.get(f"current_period_{edge}"))
    return ts if isinstance(ts, int) else None


def _period_of(sub: stripe.Subscription, edge: str) -> int:
    ts = period_timestamp(sub.to_dict(), edge)
    if ts is None:
        raise ValueError(f"subscription {sub.id} has no current_period_{edge}")
    return ts


def get_payment_gateway() -> PaymentGateway:
    s = get_settings()
    return StripeGateway(
        s.stripe_secret_key,
        s.stripe_webhook_secret,
        s.stripe_connect_country,
        s.stripe_thin_webhook_secret,
        s.stripe_platform_webhook_secret,
        s.stripe_portal_configuration,
        s.stripe_api_base,
    )
