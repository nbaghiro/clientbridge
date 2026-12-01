from datetime import datetime
from typing import Literal

from sqlalchemy import (
    BigInteger,
    DateTime,
    ForeignKey,
    Index,
    SmallInteger,
    String,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from clientbridge.core.db import Base
from clientbridge.models.base import BusinessScoped, PKMixin, TimestampMixin, enum_check

FileParent = Literal[
    "business", "subject", "item", "signature", "form_response", "booking", "client", "user"
]
FilePurpose = Literal["logo", "image", "photo", "signature", "attachment"]
WebhookProvider = Literal["stripe", "twilio", "resend"]
WebhookStatus = Literal["pending", "processed", "failed"]
DevicePlatform = Literal["ios", "android", "web"]


class File(PKMixin, BusinessScoped, TimestampMixin, Base):
    __tablename__ = "files"
    __table_args__ = (
        enum_check("files", "parent_type", FileParent),
        enum_check("files", "purpose", FilePurpose),
        Index("ix_files_parent", "business_id", "parent_type", "parent_id"),
    )

    parent_type: Mapped[FileParent] = mapped_column(String, nullable=False)
    parent_id: Mapped[str] = mapped_column(String, nullable=False)
    purpose: Mapped[FilePurpose | None] = mapped_column(String)
    s3_key: Mapped[str] = mapped_column(String, nullable=False)
    content_type: Mapped[str | None] = mapped_column(String)
    size: Mapped[int | None] = mapped_column(BigInteger)
    # set once the bytes are confirmed in storage; until then the row is a pending upload
    uploaded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # when staff shared a booking photo with the client; until then it stays inside the business
    shared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Audit(PKMixin, BusinessScoped, Base):
    """Append-only — created_at only (no updated_at)."""

    __tablename__ = "audits"
    __table_args__ = (
        Index("ix_audit_entity", "business_id", "entity_type", "entity_id"),
        Index("ix_audit_created", "business_id", "created_at"),
        Index("ix_audit_performed_by", "performed_by"),
    )

    performed_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"))
    action: Mapped[str] = mapped_column(String, nullable=False)
    entity_type: Mapped[str] = mapped_column(String, nullable=False)
    entity_id: Mapped[str] = mapped_column(String, nullable=False)
    changes: Mapped[dict[str, object]] = mapped_column(JSONB, default=dict, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Webhook(PKMixin, TimestampMixin, Base):
    """Not business-scoped — inbound provider events, routed during processing."""

    __tablename__ = "webhooks"
    __table_args__ = (
        enum_check("webhooks", "provider", WebhookProvider),
        enum_check("webhooks", "status", WebhookStatus),
        Index("ix_webhook_provider_status", "provider", "status"),
    )

    provider: Mapped[WebhookProvider] = mapped_column(String, nullable=False)
    event: Mapped[str] = mapped_column(String, nullable=False)
    # a Stripe event body is cleared once handled; a failed row keeps it for diagnosis
    payload: Mapped[dict[str, object] | None] = mapped_column(JSONB)
    status: Mapped[WebhookStatus] = mapped_column(String, default="pending", nullable=False)
    processed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Device(PKMixin, BusinessScoped, TimestampMixin, Base):
    """A staff member's Expo push token, registered by the mobile app — the push outreach target."""

    __tablename__ = "devices"
    __table_args__ = (
        enum_check("devices", "platform", DevicePlatform),
        Index("ix_devices_token", "token", unique=True),
        Index("ix_devices_business", "business_id"),
        Index("ix_devices_user", "user_id"),
    )

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), nullable=False)
    token: Mapped[str] = mapped_column(String, nullable=False)
    platform: Mapped[DevicePlatform] = mapped_column(String, nullable=False)


class NotificationRead(PKMixin, BusinessScoped, TimestampMixin, Base):
    """What one member has read in the bell, on any of their devices."""

    __tablename__ = "notification_reads"
    __table_args__ = (UniqueConstraint("staff_id", name="uq_notification_reads_staff"),)

    staff_id: Mapped[str] = mapped_column(ForeignKey("staff.id"), nullable=False)
    # everything up to here is read; a newer item is read once opened
    seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    read_ids: Mapped[list[str]] = mapped_column(
        JSONB, default=list, server_default="[]", nullable=False
    )


class IdempotencyKey(PKMixin, BusinessScoped, TimestampMixin, Base):
    """Command replay guard: a repeated (business, scope, key) with the same request replays."""

    __tablename__ = "commands"
    __table_args__ = (
        UniqueConstraint("business_id", "scope", "key", name="uq_idempotency_scope_key"),
    )

    scope: Mapped[str] = mapped_column(String, nullable=False)
    key: Mapped[str] = mapped_column(String, nullable=False)
    response: Mapped[dict[str, object]] = mapped_column(JSONB, nullable=False)
    request_hash: Mapped[str | None] = mapped_column(String)


class SyncReceipt(PKMixin, BusinessScoped, Base):
    __tablename__ = "sync_receipts"
    __table_args__ = (
        UniqueConstraint("user_id", "device_id", "operation_id", name="uq_sync_receipt_operation"),
        Index("ix_sync_receipt_created", "created_at"),
    )

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), nullable=False)
    device_id: Mapped[str] = mapped_column(String, nullable=False)
    operation_id: Mapped[str] = mapped_column(String, nullable=False)
    payload_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    version: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    result: Mapped[dict[str, int]] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
