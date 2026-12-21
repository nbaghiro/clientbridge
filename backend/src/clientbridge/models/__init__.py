"""Import every domain module so the Base re-exported here carries all tables."""

from clientbridge.core.db import Base
from clientbridge.models import (
    assistant,
    billing,
    business,
    catalog,
    clients,
    documents,
    ledger,
    messaging,
    payments,
    platform,
    returning,
    reviews,
    scheduling,
)

__all__ = [
    "Base",
    "assistant",
    "billing",
    "business",
    "catalog",
    "clients",
    "documents",
    "ledger",
    "messaging",
    "payments",
    "platform",
    "returning",
    "reviews",
    "scheduling",
]
