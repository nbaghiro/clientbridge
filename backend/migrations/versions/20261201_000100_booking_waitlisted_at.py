"""Tell a place in a class line from a request for a seat, once either is canceled."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "cb0045"
down_revision: str | None = "cb0044"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("bookings", sa.Column("waitlisted_at", sa.DateTime(timezone=True), nullable=True))
    op.execute(
        "UPDATE bookings SET waitlisted_at = bookings.created_at FROM slots "
        "WHERE slots.id = bookings.slot_id AND (bookings.status = 'waitlisted' OR ("
        "bookings.status = 'canceled' AND bookings.confirmed_at IS NULL AND slots.capacity > 1))"
    )


def downgrade() -> None:
    op.drop_column("bookings", "waitlisted_at")
