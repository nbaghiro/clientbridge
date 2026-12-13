from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.config import get_settings
from clientbridge.integrations.llm import assistant_offered
from clientbridge.models.business import Staff


async def offered_businesses(db: AsyncSession, user_id: str) -> list[str]:
    """The person's businesses where the assistant is offered; the apps show it only there."""
    if not get_settings().assistant_provider:
        return []
    memberships = await db.scalars(
        select(Staff.business_id)
        .where(Staff.user_id == user_id, Staff.status == "active")
        .order_by(Staff.business_id)
    )
    return [business_id for business_id in memberships if assistant_offered(business_id)]
