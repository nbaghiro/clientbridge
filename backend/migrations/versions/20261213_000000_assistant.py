"""Add the assistant: the owner's switch, conversations, proposals and memories as notes."""

from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "cb0046"
down_revision: str | None = "cb0045"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _timestamps() -> list[sa.Column[datetime]]:
    return [
        sa.Column(
            name,
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        )
        for name in ("created_at", "updated_at")
    ]


def upgrade() -> None:
    op.add_column(
        "businesses",
        sa.Column("assistant_enabled", sa.Boolean(), server_default="false", nullable=False),
    )
    op.create_table(
        "conversations",
        sa.Column("business_id", sa.String(), nullable=False),
        sa.Column("user_id", sa.String(), nullable=False),
        sa.Column(
            "turns", postgresql.JSONB(astext_type=sa.Text()), server_default="[]", nullable=False
        ),
        sa.Column("id", sa.String(), nullable=False),
        *_timestamps(),
        sa.ForeignKeyConstraint(["business_id"], ["businesses.id"]),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_conversations_user", "conversations", ["business_id", "user_id", "updated_at"]
    )
    op.create_table(
        "proposals",
        sa.Column("business_id", sa.String(), nullable=False),
        sa.Column("subject_type", sa.String(), nullable=True),
        sa.Column("subject_id", sa.String(), nullable=True),
        sa.Column("conversation_id", sa.String(), nullable=True),
        sa.Column("status", sa.String(), nullable=False),
        sa.Column("steps", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("snoozed_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("decided_by", sa.String(), nullable=True),
        sa.Column("id", sa.String(), nullable=False),
        *_timestamps(),
        sa.CheckConstraint(
            "subject_type IS NULL OR subject_type IN "
            "('thread', 'invoice', 'payment', 'booking', 'client')",
            name="ck_proposals_subject_type",
        ),
        sa.CheckConstraint(
            "status IN ('open', 'approved', 'dismissed')", name="ck_proposals_status"
        ),
        sa.ForeignKeyConstraint(["business_id"], ["businesses.id"]),
        sa.ForeignKeyConstraint(["conversation_id"], ["conversations.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["decided_by"], ["users.id"]),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ux_proposals_open_subject",
        "proposals",
        ["business_id", "subject_type", "subject_id"],
        unique=True,
        postgresql_where=sa.text(
            "status = 'open' AND conversation_id IS NULL AND subject_id IS NOT NULL"
        ),
    )
    op.create_index("ix_proposals_business", "proposals", ["business_id", "status", "created_at"])
    op.drop_constraint("ck_notes_parent_type", "notes", type_="check")
    op.create_check_constraint(
        "ck_notes_parent_type",
        "notes",
        "parent_type IN ('client', 'subject', 'booking', 'business', 'user')",
    )


def downgrade() -> None:
    op.execute("DELETE FROM notes WHERE parent_type IN ('business', 'user')")
    op.drop_constraint("ck_notes_parent_type", "notes", type_="check")
    op.create_check_constraint(
        "ck_notes_parent_type", "notes", "parent_type IN ('client', 'subject', 'booking')"
    )
    op.drop_table("proposals")
    op.drop_table("conversations")
    op.drop_column("businesses", "assistant_enabled")
