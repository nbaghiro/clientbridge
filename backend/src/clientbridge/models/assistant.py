from datetime import datetime
from typing import Literal

from sqlalchemy import DateTime, ForeignKey, Index, String, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from clientbridge.core.db import Base
from clientbridge.models.base import PKMixin, TimestampMixin, enum_check

ProposalSubject = Literal["thread", "invoice", "payment", "booking", "client"]
ProposalStatus = Literal["open", "approved", "dismissed"]


class Conversation(PKMixin, TimestampMixin, Base):
    """Server-only: a person's chat with the assistant, kept 30 days."""

    __tablename__ = "conversations"
    __table_args__ = (Index("ix_conversations_user", "business_id", "user_id", "updated_at"),)

    business_id: Mapped[str] = mapped_column(ForeignKey("businesses.id"), nullable=False)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), nullable=False)
    # appended with turns || $1, never rewritten
    turns: Mapped[list[dict[str, object]]] = mapped_column(
        JSONB, default=list, server_default="[]", nullable=False
    )


class Proposal(PKMixin, TimestampMixin, Base):
    __tablename__ = "proposals"
    __table_args__ = (
        enum_check("proposals", "subject_type", ProposalSubject, nullable=True),
        enum_check("proposals", "status", ProposalStatus),
        # a playbook keeps one open proposal per subject
        Index(
            "ux_proposals_open_subject",
            "business_id",
            "subject_type",
            "subject_id",
            unique=True,
            postgresql_where=text(
                "status = 'open' AND conversation_id IS NULL AND subject_id IS NOT NULL"
            ),
        ),
        Index("ix_proposals_business", "business_id", "status", "created_at"),
    )

    business_id: Mapped[str] = mapped_column(ForeignKey("businesses.id"), nullable=False)
    subject_type: Mapped[ProposalSubject | None] = mapped_column(String)
    subject_id: Mapped[str | None] = mapped_column(String)
    # set for the chat and wrap-up; a playbook's proposal has none
    conversation_id: Mapped[str | None] = mapped_column(
        ForeignKey("conversations.id", ondelete="CASCADE")
    )
    status: Mapped[ProposalStatus] = mapped_column(String, nullable=False)
    # each {route, body, result, question}; a step with a result has run
    steps: Mapped[list[dict[str, object]]] = mapped_column(JSONB, nullable=False)
    snoozed_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    decided_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"))
