import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.deps import get_auth_email_secret
from clientbridge.main import app
from clientbridge.models.business import User
from clientbridge.models.platform import Device
from tests.conftest import BIZ, Factory

URL = "/webhooks/auth-password"
GOOD = {"X-Webhook-Secret": "testsecret"}
STRANGER = "0b8f6a4e-2c1d-4e7a-9f3b-5d6c7e8f9a0b"


async def _phones(db: AsyncSession, business_id: str = BIZ, **tokens: str) -> None:
    db.add_all(
        Device(
            id=f"dvt_{token}", business_id=business_id, user_id=user, token=token, platform="ios"
        )
        for token, user in tokens.items()
    )
    await db.flush()


async def _registered(db: AsyncSession) -> set[str]:
    return set(await db.scalars(select(Device.token)))


async def _identity(db: AsyncSession, user_id: str) -> str:
    identity = await db.scalar(select(User.identity_id).where(User.id == user_id))
    assert identity is not None
    return identity


async def test_a_new_password_forgets_every_phone_of_that_person_in_every_business(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    other = await factory.business()
    await _phones(db, Own="us_dev", Old="us_dev", Die="us_diego")
    await _phones(db, other.id, There="us_dev")
    before = await _registered(db)
    body = {"identity_id": await _identity(db, "us_dev"), "email": "owner@example.ca"}
    for _ in range(2):
        assert (await api.post(URL, json=body, headers=GOOD)).status_code == 200
        assert await _registered(db) == before - {"Own", "Old", "There"}


async def test_an_identity_with_no_profile_forgets_nothing(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    await _phones(db, Own="us_dev")
    before = await _registered(db)
    body = {"identity_id": STRANGER}
    assert (await api.post(URL, json=body, headers=GOOD)).status_code == 200
    assert await _registered(db) == before


@pytest.mark.parametrize("headers", [{"X-Webhook-Secret": "wrong"}, {}])
async def test_bad_secret_401_forgets_nothing(
    api: httpx.AsyncClient, db: AsyncSession, headers: dict[str, str]
) -> None:
    await _phones(db, Own="us_dev")
    body = {"identity_id": await _identity(db, "us_dev")}
    assert (await api.post(URL, json=body, headers=headers)).status_code == 401
    assert "Own" in await _registered(db)


async def test_unset_server_secret_401(api: httpx.AsyncClient, db: AsyncSession) -> None:
    app.dependency_overrides[get_auth_email_secret] = lambda: ""
    await _phones(db, Own="us_dev")
    body = {"identity_id": await _identity(db, "us_dev")}
    response = await api.post(URL, json=body, headers={"X-Webhook-Secret": ""})
    assert response.status_code == 401
    assert "Own" in await _registered(db)


@pytest.mark.parametrize("body", [{}, {"identity_id": "us_dev"}, {"identity_id": ""}])
async def test_malformed_hook_body_422(api: httpx.AsyncClient, body: dict[str, str]) -> None:
    assert (await api.post(URL, json=body, headers=GOOD)).status_code == 422
