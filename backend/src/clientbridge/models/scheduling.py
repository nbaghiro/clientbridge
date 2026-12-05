import datetime as dt
from datetime import date, datetime, time
from typing import Literal

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    SmallInteger,
    String,
    Time,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Mapped, mapped_column

from clientbridge.core.db import Base
from clientbridge.models.base import BusinessScoped, PKMixin, SoftDelete, TimestampMixin, enum_check

SlotStatus = Literal["scheduled", "canceled", "completed"]
BookingStatus = Literal["pending", "confirmed", "completed", "canceled", "no_show", "waitlisted"]
BookingSource = Literal["online", "manual"]
DepositStatus = Literal["none", "pending", "collected", "applied", "forfeited", "refunded"]
HoursBasis = Literal["recurring", "date", "exception"]
RecurrenceFrequency = Literal["day", "week", "month"]
RecurrenceStatus = Literal["active", "ended", "canceled"]
MonthlyBy = Literal["date", "weekday"]
Weekday = Literal["MO", "TU", "WE", "TH", "FR", "SA", "SU"]


class Slot(PKMixin, BusinessScoped, TimestampMixin, Base):
    __tablename__ = "slots"
    __table_args__ = (
        enum_check("slots", "status", SlotStatus),
        Index("ix_slots_staff_start", "business_id", "staff_id", "starts_at"),
        Index("ix_slots_business_start", "business_id", "starts_at"),
        Index(
            "ix_slots_resource_start",
            "business_id",
            "resource_id",
            "starts_at",
            postgresql_where=text("resource_id IS NOT NULL"),
        ),
        Index("ix_slots_item", "item_id"),
        Index("ix_slots_recurrence", "recurrence_id"),
        Index("ix_slots_resource_id", "resource_id"),
        Index("ix_slots_staff_id", "staff_id"),
    )

    item_id: Mapped[str] = mapped_column(ForeignKey("items.id"), nullable=False)
    staff_id: Mapped[str] = mapped_column(ForeignKey("staff.id"), nullable=False)
    # the room or equipment the visit holds, one of its service's pool
    resource_id: Mapped[str | None] = mapped_column(ForeignKey("resources.id"))
    recurrence_id: Mapped[str | None] = mapped_column(ForeignKey("recurrences.id"))
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    ends_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    capacity: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    status: Mapped[SlotStatus] = mapped_column(String, default="scheduled", nullable=False)


class Booking(PKMixin, BusinessScoped, TimestampMixin, SoftDelete, Base):
    __tablename__ = "bookings"
    __table_args__ = (
        enum_check("bookings", "status", BookingStatus),
        enum_check("bookings", "source", BookingSource),
        enum_check("bookings", "deposit_status", DepositStatus),
        Index("ix_bookings_slot", "business_id", "slot_id"),
        Index("ix_bookings_client", "business_id", "client_id"),
        Index("ix_bookings_status", "business_id", "status"),
        Index("ix_bookings_staff", "business_id", "staff_id"),
        Index("ix_bookings_estimate", "business_id", "estimate_id"),
        Index("ix_bookings_invoice", "invoice_id"),
        Index("ix_bookings_order", "order_id"),
        Index("ix_bookings_package", "package_id"),
        Index("ix_bookings_subscription", "subscription_id"),
        Index("ix_bookings_subject", "subject_id"),
        Index("ix_bookings_client_id", "client_id"),
        Index("ix_bookings_estimate_id", "estimate_id"),
        Index("ix_bookings_slot_id", "slot_id"),
        Index("ix_bookings_staff_id", "staff_id"),
    )

    slot_id: Mapped[str] = mapped_column(ForeignKey("slots.id"), nullable=False)
    # the slot's start, copied so device sync can window bookings by month
    starts_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    # copied from the slot's staff so the per-staff sync streams slice bookings directly
    staff_id: Mapped[str | None] = mapped_column(ForeignKey("staff.id"))
    client_id: Mapped[str] = mapped_column(ForeignKey("clients.id"), nullable=False)
    subject_id: Mapped[str | None] = mapped_column(ForeignKey("subjects.id"))
    package_id: Mapped[str | None] = mapped_column(ForeignKey("packages.id"))
    # the membership whose included visits covered this one
    subscription_id: Mapped[str | None] = mapped_column(ForeignKey("subscriptions.id"))
    invoice_id: Mapped[str | None] = mapped_column(ForeignKey("invoices.id"))
    # the accepted estimate this visit was booked from; one live booking per estimate
    estimate_id: Mapped[str | None] = mapped_column(ForeignKey("estimates.id"))
    status: Mapped[BookingStatus] = mapped_column(String, default="pending", nullable=False)
    source: Mapped[BookingSource] = mapped_column(String, default="manual", nullable=False)
    price_cents: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    deposit_amount_cents: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    # lifecycle only, set as the ledger books the deposit; the amounts live in the ledger
    deposit_status: Mapped[DepositStatus] = mapped_column(String, default="none", nullable=False)
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # when they joined a full class's line, kept once seated or let go
    waitlisted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # when the member set off for the visit, and when they (or the client) arrived
    departed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    checked_in_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # the desk sale carrying this visit, and when it was paid (staff replicas have no ledger)
    order_id: Mapped[str | None] = mapped_column(ForeignKey("orders.id"))
    charged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    canceled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reminded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # reminder sent
    # the client's link to view, move or cancel; the token is the only credential
    manage_token: Mapped[str | None] = mapped_column(String, unique=True)
    # the moves the client made from that link, and when they made the last one
    reschedule_count: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False
    )
    rescheduled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Hours(PKMixin, BusinessScoped, TimestampMixin, Base):
    __tablename__ = "hours"
    __table_args__ = (
        enum_check("hours", "basis", HoursBasis),
        CheckConstraint(
            "basis != 'exception' OR (starts_at IS NOT NULL AND ends_at > starts_at)",
            name="ck_hours_exception_window",
        ),
        CheckConstraint("basis = 'exception' OR staff_id IS NOT NULL", name="ck_hours_staff"),
        CheckConstraint(
            "basis != 'recurring' OR "
            "(weekday IS NOT NULL AND weekday BETWEEN 0 AND 6 AND date IS NULL)",
            name="ck_hours_recurring_day",
        ),
        CheckConstraint(
            "basis != 'date' OR (date IS NOT NULL AND weekday IS NULL)",
            name="ck_hours_explicit_date",
        ),
        CheckConstraint(
            "(start_time IS NULL AND end_time IS NULL) OR "
            "(start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)",
            name="ck_hours_local_window",
        ),
        CheckConstraint(
            "basis = 'exception' OR (starts_at IS NULL AND ends_at IS NULL AND reason IS NULL)",
            name="ck_hours_exception_fields",
        ),
        Index("ix_hours_staff", "business_id", "staff_id", "basis"),
        Index("ix_hours_exception", "business_id", "basis", "starts_at"),
        Index("ix_hours_staff_id", "staff_id"),
    )

    # null only on an exception: a closure of the whole business
    staff_id: Mapped[str | None] = mapped_column(ForeignKey("staff.id"))
    basis: Mapped[HoursBasis] = mapped_column(String, nullable=False)
    weekday: Mapped[int | None] = mapped_column(SmallInteger)  # 0..6 for recurring
    date: Mapped[dt.date | None] = mapped_column(Date)  # one-off
    start_time: Mapped[time | None] = mapped_column(Time)
    end_time: Mapped[time | None] = mapped_column(Time)  # null = all-day
    available: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    note: Mapped[str | None] = mapped_column(String)
    starts_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))  # exception only
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str | None] = mapped_column(String)


class Resource(PKMixin, BusinessScoped, TimestampMixin, Base):
    __tablename__ = "resources"
    __table_args__ = (
        Index("ux_resources_business_name", "business_id", func.lower(text("name")), unique=True),
    )

    name: Mapped[str] = mapped_column(String, nullable=False)
    # an inactive room keeps its visits and is offered for no new ones
    active: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )


class Recurrence(PKMixin, BusinessScoped, TimestampMixin, Base):
    __tablename__ = "recurrences"
    __table_args__ = (
        enum_check("recurrences", "frequency", RecurrenceFrequency),
        enum_check("recurrences", "status", RecurrenceStatus),
        enum_check("recurrences", "monthly_by", MonthlyBy),
        Index("ix_recurrences_status", "business_id", "status"),
        Index("ix_recurrences_client", "client_id"),
        Index("ix_recurrences_item", "item_id"),
        Index("ix_recurrences_staff", "staff_id"),
    )

    item_id: Mapped[str] = mapped_column(ForeignKey("items.id"), nullable=False)
    staff_id: Mapped[str | None] = mapped_column(ForeignKey("staff.id"))
    client_id: Mapped[str | None] = mapped_column(ForeignKey("clients.id"))
    frequency: Mapped[RecurrenceFrequency] = mapped_column(String, nullable=False)
    interval: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    byday: Mapped[list[Weekday] | None] = mapped_column(ARRAY(String))
    # monthly series: the same date each month, or the same weekday (the 2nd Tuesday)
    monthly_by: Mapped[MonthlyBy] = mapped_column(
        String, default="date", server_default="date", nullable=False
    )
    count: Mapped[int | None] = mapped_column(Integer)
    until: Mapped[date | None] = mapped_column(Date)
    status: Mapped[RecurrenceStatus] = mapped_column(String, default="active", nullable=False)


class Addon(PKMixin, BusinessScoped, TimestampMixin, Base):
    """A product the client added to a visit when booking; it joins the visit's invoice."""

    __tablename__ = "addons"
    __table_args__ = (
        CheckConstraint("quantity > 0", name="ck_addons_quantity"),
        Index("ix_addons_booking", "business_id", "booking_id"),
        Index("ix_addons_item", "item_id"),
        Index("ix_addons_staff", "staff_id"),
        Index("ix_addons_booking_id", "booking_id"),
    )

    booking_id: Mapped[str] = mapped_column(ForeignKey("bookings.id"), nullable=False)
    staff_id: Mapped[str | None] = mapped_column(ForeignKey("staff.id"))  # copied for staff sync
    item_id: Mapped[str] = mapped_column(ForeignKey("items.id"), nullable=False)
    description: Mapped[str] = mapped_column(String, nullable=False)
    quantity: Mapped[int] = mapped_column(Integer, nullable=False)
    unit_amount_cents: Mapped[int] = mapped_column(BigInteger, nullable=False)
