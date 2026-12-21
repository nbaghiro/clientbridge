from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from clientbridge.core.mirrors import Mirror
from clientbridge.models.payments import (
    DisputeStatus,
    Payment,
    PaymentMethod,
    PaymentStatus,
    PayMethod,
)
from clientbridge.schemas.public import PublicAddress, PublicBrand


class ConnectSessionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    component: Literal["onboarding", "account", "notices", "payments", "payouts"]


class ConnectSessionOut(BaseModel):
    client_secret: str


KycStatus = Literal["not_started", "pending", "restricted", "payouts_paused", "enabled", "disabled"]


class RequirementErrorOut(BaseModel):
    requirement: str
    code: str = Field(
        description="Stripe's error code, such as verification_failed_id_number_match"
    )


class ConnectStatus(BaseModel):
    connected: bool
    charges_enabled: bool
    payouts_enabled: bool = False
    kyc_status: KycStatus = Field(
        default="not_started",
        description="restricted: card payments are off; payouts_paused: cards on, payouts held",
    )
    disabled_reason: str | None = None
    currently_due: list[str] = Field(
        default_factory=list, description="What the business must still submit to Stripe"
    )
    past_due: list[str] = Field(default_factory=list)
    requirement_errors: list[RequirementErrorOut] = Field(
        default_factory=list, description="Why Stripe rejected details the business sent"
    )
    current_deadline: datetime | None = Field(
        default=None, description="When Stripe pauses payouts if what is due isn't sent"
    )
    payouts_hold: str | None = Field(
        default=None,
        description="Stripe's reason payouts are off, such as requirements_pending_verification",
    )
    bank_errored: bool = Field(
        default=False,
        description="A payout to the bank failed, so payouts are off until the bank is replaced",
    )
    foreign_bank: bool = Field(
        default=False,
        description="No bank takes CAD, so Stripe converts payouts into a currency not tracked",
    )
    available_cents: int | None = Field(
        default=None, description="The Stripe balance available to pay out, when connected"
    )

    pending_cents: int | None = Field(
        default=None, description="The Stripe balance not yet available to pay out"
    )


class PayoutOut(BaseModel):
    id: str
    amount_cents: int
    arrival_at: datetime | None
    occurred_at: datetime
    status: Literal["pending", "in_transit", "paid", "failed", "canceled"]


class PayoutsOut(BaseModel):
    payouts: list[PayoutOut] = Field(default_factory=list)
    next_cursor: str | None = None
    foreign_bank: bool = Field(
        default=False, description="Payouts in another currency are left out of the list"
    )


class PayoutTransactionOut(BaseModel):
    id: str
    source: str | None
    kind: str
    amount_cents: int
    fee_cents: int
    net_cents: int
    currency: str
    occurred_at: datetime


class PayoutContentsOut(BaseModel):
    status: Literal["available", "pending", "unavailable"]
    transactions: list[PayoutTransactionOut] = Field(default_factory=list)
    next_cursor: str | None = None


class SetupIntentOut(BaseModel):
    client_secret: str
    stripe_account_id: str


RefundReason = Literal["service", "skipped", "duplicate", "canceled", "other"]


class RefundIn(Mirror):
    mirrors = Payment

    amount_cents: int | None = Field(default=None, description="Null refunds what is left")
    reason: RefundReason | None = None
    notify: bool = Field(default=True, description="Send the client the credit note")


class RefundOut(Mirror):
    mirrors = Payment

    refund_id: str
    status: PaymentStatus
    credit_note: str | None = None


class PaymentCancelOut(Mirror):
    mirrors = Payment

    id: str
    status: PaymentStatus


class DisputeEvidenceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    body: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20000)
    ] = Field(description="The business's account of the payment, sent to the bank as written")


class DisputeEvidenceOut(Mirror):
    mirrors = Payment

    id: str
    dispute_status: DisputeStatus | None
    dispute_respond_by: datetime | None


class RefundPart(BaseModel):
    category: str = Field(description="revenue, tax, deposit, deferred or gift_card")
    code: str = Field(description="The tax code for a tax part, else empty")
    cents: int


RefundBlock = Literal[
    "not_succeeded",
    "already_refunded",
    "gift_card_expired",
    "gift_card_redeemed",
    "package_expired",
    "package_used",
    "whole_only",
    "payment_disputed",
    "refund_refused",
    "dispute_lost",
]


class RefundPreview(BaseModel):
    payment_id: str
    amount_cents: int
    refunded_cents: int
    left_cents: int
    fee_cents: int
    refund_cents: int = Field(description="What this preview refunds")
    whole_only: bool = Field(description="Only a full refund is allowed")
    blocked: RefundBlock | None = Field(
        default=None, description="Why nothing can be refunded, as a code the client renders"
    )
    by_hand: bool = Field(description="Money goes back outside Stripe (cash, cheque, e-Transfer)")
    next_credit_note: str
    parts: list[RefundPart]


class PaymentMethodOut(Mirror):
    mirrors = PaymentMethod

    id: str
    client_id: str
    brand: str | None
    last4: str | None
    preferred: bool


class DetachResult(BaseModel):
    detached: bool


TaxFamily = Literal["federal", "provincial"]


class RemittanceIn(BaseModel):
    period_start: date
    period_end: date
    family: TaxFamily | None = Field(
        default=None,
        description="federal files GST/HST, provincial files PST/QST; omitted files every code",
    )
    itc_cents: int = Field(
        default=0, ge=0, description="Input tax credits claimed against GST/HST (federal only)"
    )
    confirmation: str | None = Field(default=None, max_length=80)
    filed_on: date | None = Field(default=None, description="Defaults to today")
    tax_cents: int | None = Field(
        default=None,
        description="The tax the form showed, before credits; refused with return_changed when "
        "the days left to file now hold another amount",
    )


class RemittanceOut(BaseModel):
    period_start: date
    period_end: date
    family: TaxFamily | None
    by_code: dict[str, int]
    itc_cents: int
    total_cents: int = Field(
        description="What was paid: the tax owed less input tax credits; negative when more tax "
        "was refunded than collected, so the return claims it back"
    )
    confirmation: str | None
    filed_on: date


class FiledReturn(BaseModel):
    id: str
    family: TaxFamily | None
    period_start: date
    period_end: date
    by_code: dict[str, int]
    itc_cents: int
    paid_cents: int
    confirmation: str | None
    filed_on: date


class FilingPeriod(BaseModel):
    start: date
    end: date
    due: date
    federal_cents: int = Field(
        description="GST/HST booked in the period, before credits; once part of it is filed, "
        "only the days still to file"
    )
    provincial_cents: int = Field(
        description="PST/QST booked in the period; once part of it is filed, only the days "
        "still to file"
    )
    taxable_cents: int = Field(
        description="Sales before tax booked on the same days as federal_cents (line 101)"
    )
    provincial_taxable_cents: int = Field(
        description="Sales that carried PST/QST on the same days as provincial_cents"
    )
    federal_status: Literal["open", "due", "filed"]
    provincial_status: Literal["open", "due", "filed", "none"]
    returns: list[FiledReturn]


class TaxFilings(BaseModel):
    frequency: str
    registered: bool
    federal_code: str | None = Field(description="GST or HST, from the province")
    provincial_code: str | None = Field(description="PST or QST, when the province has one")
    provincial_rate_bps: int | None
    gst_hst_number: str | None
    qst_number: str | None
    federal_set_aside_cents: int = Field(description="GST/HST collected and not yet filed")
    provincial_set_aside_cents: int = Field(description="PST/QST collected and not yet filed")
    next_due: date | None
    periods: list[FilingPeriod] = Field(description="Newest first")


class PublicDocLine(BaseModel):
    description: str
    quantity: float
    unit_amount_cents: int
    amount_cents: int = Field(description="After the line's own discount")
    tax_codes: list[str]
    discount_cents: int = Field(default=0, description="The line's own discount")
    discount_reason: str | None = None


class PublicDocTax(BaseModel):
    code: str
    rate_bps: int
    base_cents: int
    cents: int


class PublicCredit(Mirror):
    mirrors = Payment

    kind: Literal["payment", "deposit"]
    method: PayMethod | None
    amount_cents: int
    tip_cents: int = Field(description="The tip paid with this payment, on top of the invoice")
    at: datetime | None


class PublicRefund(Mirror):
    mirrors = Payment

    credit_note: str
    amount_cents: int
    paid_at: datetime | None


class PublicInvoice(BaseModel):
    tip_base_cents: int = Field(
        default=0, description="Service subtotal before tax; excludes retail and entitlements"
    )
    number: int | None
    business_name: str
    brand: PublicBrand
    address: PublicAddress = Field(default_factory=PublicAddress)
    phone: str | None = Field(default=None, description="The business's legal phone number")
    currency: str
    timezone: str = Field(description="The business's IANA time zone, which its times are shown in")
    subtotal_cents: int = 0
    tax_total_cents: int = 0
    total_cents: int
    balance_cents: int
    status: str
    accepts_card: bool
    paying: bool = Field(
        default=False,
        description="Stripe took payments covering the balance that haven't settled with us yet",
    )
    clearing: bool = Field(
        default=False, description="One of the payments Stripe took is a bank debit still clearing"
    )
    paying_part: bool = Field(
        default=False,
        description="Stripe took a part of the balance that hasn't settled yet, so the link asks "
        "for the rest once it does",
    )
    contact_phone: str | None = Field(
        default=None, description="The business's public phone, for paying when it takes no cards"
    )
    contact_email: str | None = Field(
        default=None, description="The business's public email, for paying when it takes no cards"
    )
    client_name: str | None = None
    issued_at: datetime | None = None
    due_at: datetime | None = None
    notes: str | None = None
    gst_hst_number: str | None = None
    qst_number: str | None = None
    lines: list[PublicDocLine] = Field(default_factory=list)
    discount_cents: int = Field(default=0, description="The discount off the whole invoice")
    discount_reason: str | None = None
    taxes: list[PublicDocTax] = Field(default_factory=list)
    credits: list[PublicCredit] = Field(default_factory=list)
    refunds: list[PublicRefund] = Field(
        default_factory=list,
        description="Each credit note issued against the invoice, oldest first",
    )
    tip_for: list[str] = Field(
        default_factory=list, description="First names of the staff a tip on this invoice goes to"
    )


class TipShareIn(BaseModel):
    staff_id: str
    cents: int = Field(gt=0)


class PublicPayIn(BaseModel):
    balance_cents: int = Field(
        ge=0, description="The balance the client was shown; a different balance is refused"
    )
    tip_cents: int = Field(default=0, ge=0, description="A tip for the staff, outside tax")


class PublicCardIntent(BaseModel):
    client_secret: str
    stripe_account_id: str
    amount_cents: int = Field(description="What the card is charged: the balance plus the tip")


class InvoicePaymentIn(Mirror):
    mirrors = Payment

    method: Literal["cash", "etransfer", "cheque", "card"] = Field(
        description="cash, an e-Transfer already received, a cheque, or the client's saved card"
    )
    amount_cents: int = Field(gt=0)
    tendered_cents: int | None = Field(
        default=None, gt=0, description="Cash handed over; the change is what is above the amount"
    )
    reference: str | None = Field(
        default=None, max_length=80, description="Cheque number or e-Transfer reference"
    )
    received_on: date | None = Field(
        default=None, description="When an e-Transfer or cheque arrived; today when omitted"
    )
    note: str | None = Field(default=None, max_length=500)
    payment_method_id: str | None = Field(
        default=None, description="Card only: a saved card of the invoice's client, or 'default'"
    )
    send_receipt: bool = True


class InvoicePaymentOut(Mirror):
    mirrors = Payment

    payment_id: str
    status: PaymentStatus
    amount_cents: int
    change_cents: int
    balance_cents: int
    client_secret: str | None = None


class PaymentSetupLinkIn(BaseModel):
    text: bool = Field(default=False, description="Also text the link to the client's mobile")


class PaymentSetupLinkOut(BaseModel):
    id: str
    url: str
    expires_at: datetime
    texted: bool = False


class PaymentSetupLinkStatus(BaseModel):
    id: str
    verifying: bool = Field(description="The client entered the account and Stripe is checking it")
    expires_at: datetime


class PublicPaymentSetup(BaseModel):
    brand: PublicBrand
    business_name: str
    client_name: str
    expires_at: datetime
    status: str
    stripe_account_id: str
    client_secret: str | None = None
    verification_url: str | None = None


class PublicPaymentSetupStart(BaseModel):
    email: str = Field(
        max_length=254,
        pattern=r"^[^\s@]+@[^\s@]+\.[^\s@]+$",
        description="Where Stripe sends the mandate and debit notices; Clientbridge keeps none",
    )
