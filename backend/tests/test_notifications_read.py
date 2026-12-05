"""What a member has read in the bell, kept for their other devices."""

from datetime import datetime, timedelta

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.models.business import Business, User
from clientbridge.models.platform import NotificationRead
from clientbridge.schemas.notifications import READ_KEPT
from tests.conftest import Factory
from tests.helpers import ok

URL = "/v1/notifications/read"


async def _marks(db: AsyncSession, staff_id: str) -> tuple[datetime | None, list[str]] | None:
    row = await db.scalar(
        select(NotificationRead)
        .where(NotificationRead.staff_id == staff_id)
        .execution_options(populate_existing=True)
    )
    return None if row is None else (row.seen_at, row.read_ids)


async def test_marks_add_up_and_never_go_back(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    seen = clock.now() - timedelta(hours=1)
    ok(await as_owner.post(URL, json={"read_ids": ["msg-1", "bk-1"]}))
    ok(await as_owner.post(URL, json={"read_ids": ["bk-2", "bk-1"], "seen_at": seen.isoformat()}))
    earlier = (seen - timedelta(days=1)).isoformat()
    ok(await as_owner.post(URL, json={"seen_at": earlier}))
    assert await _marks(db, "st_owner") == (seen, ["bk-2", "bk-1", "msg-1"])
    # a retry of a call that already landed changes nothing
    ok(await as_owner.post(URL, json={"read_ids": ["bk-2", "bk-1"], "seen_at": seen.isoformat()}))
    assert await _marks(db, "st_owner") == (seen, ["bk-2", "bk-1", "msg-1"])


async def test_a_clock_set_ahead_reads_nothing_still_to_come(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    ahead = (clock.now() + timedelta(days=3)).isoformat()
    ok(await as_owner.post(URL, json={"seen_at": ahead}))
    marks = await _marks(db, "st_owner")
    assert marks is not None and marks[0] is not None and marks[0] <= clock.now()


async def test_only_the_newest_marks_are_kept(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    old = [f"bk-{n}" for n in range(READ_KEPT)]
    ok(await as_owner.post(URL, json={"read_ids": old}))
    ok(await as_owner.post(URL, json={"read_ids": ["msg-new"]}))
    marks = await _marks(db, "st_owner")
    assert marks is not None and marks[1] == ["msg-new", *old[:-1]]


async def test_a_member_marks_only_their_own_bell(
    as_staff: httpx.AsyncClient, db: AsyncSession
) -> None:
    body = {"read_ids": ["bk-1"], "staff_id": "st_owner", "business_id": "bz_other"}
    ok(await as_staff.post(URL, json=body))
    assert await _marks(db, "st_diego") == (None, ["bk-1"])
    assert await _marks(db, "st_owner") is None


async def test_each_business_keeps_its_own_marks(
    as_owner: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    other = await factory.business()
    user = await db.get(User, "us_dev")
    assert user is not None
    member = await factory.staff(business=other, user=user)
    ok(await as_owner.post(URL, json={"read_ids": ["bk-1"]}))
    ok(await as_owner.post(URL, json={"read_ids": ["bk-2"]}, headers={"X-Business-Id": other.id}))
    assert await _marks(db, "st_owner") == (None, ["bk-1"])
    assert await _marks(db, member.id) == (None, ["bk-2"])


async def test_a_read_only_business_still_reads_its_bell(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    business = await db.get(Business, "bz_birchbark")
    assert business is not None
    business.plan, business.plan_status = None, "lapsed"
    business.trial_ends_at = clock.now() - timedelta(days=30)
    await db.flush()
    refused = await as_owner.post("/v1/clients", json={"name": "Lapsed"})
    assert refused.status_code == 402, refused.text
    ok(await as_owner.post(URL, json={"read_ids": ["bk-1"]}))


async def test_marking_needs_a_session(unauth: httpx.AsyncClient) -> None:
    assert (await unauth.post(URL, json={"read_ids": ["bk-1"]})).status_code == 401


@pytest.mark.parametrize(
    "body",
    [
        {"read_ids": [""]},
        {"read_ids": ["x" * 121]},
        {"read_ids": [f"bk-{n}" for n in range(READ_KEPT + 1)]},
        {"read_ids": None},
        {"seen_at": "2026-10-13T17:00:00"},
        {"seen_at": "later"},
    ],
)
async def test_malformed_marks_are_refused(
    as_owner: httpx.AsyncClient, db: AsyncSession, body: dict[str, object]
) -> None:
    assert (await as_owner.post(URL, json=body)).status_code == 422
    assert await _marks(db, "st_owner") is None
