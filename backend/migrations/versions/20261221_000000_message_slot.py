"""Tie a text sent to a class roster to its session, so it isn't taken as a reply."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "cb0047"
down_revision: str | None = "cb0046"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("messages", sa.Column("slot_id", sa.String(), nullable=True))
    op.create_foreign_key("messages_slot_id_fkey", "messages", "slots", ["slot_id"], ["id"])


def downgrade() -> None:
    op.drop_constraint("messages_slot_id_fkey", "messages", type_="foreignkey")
    op.drop_column("messages", "slot_id")
