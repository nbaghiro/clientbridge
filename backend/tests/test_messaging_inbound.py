import asyncio
from datetime import timedelta
from urllib.parse import urlencode

import httpx
import pytest
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import SessionLocal
from clientbridge.core.ids import new_id
from clientbridge.integrations.twilio import twilio_signature
from clientbridge.models.clients import Client, Consent
from clientbridge.models.messaging import Message, Thread
from clientbridge.models.platform import Device, Webhook
from clientbridge.services.consents import number_stopped, record_text_reply, texts_stopped
from clientbridge.services.messaging import unread_count
from tests.conftest import BIZ, Factory, FakePushSender
from tests.helpers import TWILIO_TOKEN, ok, summary, text_in, texted

PHONE = "+15145551111"
OTHER = "+15145552222"


async def _client_with_phone(db: AsyncSession, phone: str = PHONE) -> str:
    client = Client(
        id=new_id("client"),
        business_id=BIZ,
        name="Inbound Client",
        phone=phone,
        tags=[],
        custom_fields={},
    )
    db.add(client)
    await db.flush()
    return client.id


async def _inbound(db: AsyncSession, sid: str) -> Message | None:
    return (
        await db.execute(select(Message).where(Message.provider_ref == sid))
    ).scalar_one_or_none()


async def _webhook(db: AsyncSession, sid: str) -> Webhook:
    return (await db.execute(select(Webhook).where(Webhook.id == f"twilio_{sid}"))).scalar_one()


async def test_a_reply_lands_on_the_thread_of_the_business_that_texted(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    cid = await _client_with_phone(db)
    await texted(db, cid)
    ok(await text_in(api, {"From": PHONE, "Body": "Can I reschedule?", "MessageSid": "SM_in_1"}))
    msg = await _inbound(db, "SM_in_1")
    assert msg is not None
    assert msg.direction == "in" and msg.body == "Can I reschedule?" and msg.business_id == BIZ
    thread = (await db.execute(select(Thread).where(Thread.id == msg.thread_id))).scalar_one()
    assert thread.client_id == cid
    assert await unread_count(db, thread) == 1


async def test_a_number_stored_as_typed_still_matches(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    cid = await _client_with_phone(db, "(514) 555-1111")
    await texted(db, cid)
    ok(await text_in(api, {"From": PHONE, "Body": "hi", "MessageSid": "SM_typed"}))
    msg = await _inbound(db, "SM_typed")
    assert msg is not None and msg.business_id == BIZ


async def test_shared_phone_routes_by_destination_even_when_the_other_business_texted_last(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    ours = await _client_with_phone(db)
    rival = await factory.business(name="Rival Texts")
    rival.sms_number = "+12505550888"
    theirs = await factory.client(business=rival)
    theirs.phone = PHONE
    now = clock.now()
    await texted(db, ours, at=now - timedelta(days=2))
    await texted(db, theirs.id, business_id=rival.id, at=now - timedelta(hours=1))
    ok(
        await text_in(
            api,
            {"From": PHONE, "To": "+12505550888", "Body": "Yes please", "MessageSid": "SM_rival"},
        )
    )
    msg = await _inbound(db, "SM_rival")
    assert msg is not None and msg.business_id == rival.id

    await texted(db, ours, at=now)
    ok(await text_in(api, {"From": PHONE, "Body": "And you", "MessageSid": "SM_ours"}))
    msg = await _inbound(db, "SM_ours")
    assert msg is not None and msg.business_id == BIZ


async def test_stop_applies_only_to_the_business_it_was_routed_to(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    ours = await _client_with_phone(db)
    rival = await factory.business(name="Rival Stop")
    rival.sms_number = "+12505550888"
    theirs = await factory.client(business=rival)
    theirs.phone = PHONE
    now = clock.now()
    await texted(db, ours, at=now - timedelta(days=1))
    await texted(db, theirs.id, business_id=rival.id, at=now)
    ok(
        await text_in(
            api, {"From": PHONE, "To": "+12505550888", "Body": "STOP", "MessageSid": "SM_stop"}
        )
    )
    assert await texts_stopped(db, rival.id, theirs.id)
    assert not await texts_stopped(db, BIZ, ours)


async def test_a_stop_stays_with_the_number_when_its_client_moves_to_another(
    api: httpx.AsyncClient, as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    mover = await _client_with_phone(db)
    await texted(db, mover)
    ok(await text_in(api, {"From": PHONE, "Body": "STOP", "MessageSid": "SM_mover_stop"}))
    assert await texts_stopped(db, BIZ, mover)
    await db.execute(update(Client).where(Client.id == mover).values(phone=OTHER))
    assert not await texts_stopped(db, BIZ, mover) and await number_stopped(db, BIZ, PHONE)
    res = await as_owner.post("/v1/messages", json={"client_id": mover, "body": "New number?"})
    assert res.status_code == 200, res.text
    newcomer = await _client_with_phone(db)
    assert await texts_stopped(db, BIZ, newcomer)
    blocked = await as_owner.post("/v1/messages", json={"client_id": newcomer, "body": "Welcome"})
    assert blocked.status_code == 409


async def test_a_start_from_the_number_lifts_its_stop(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    cid = await _client_with_phone(db)
    await texted(db, cid)
    ok(await text_in(api, {"From": PHONE, "Body": "STOP", "MessageSid": "SM_lift_stop"}))
    ok(await text_in(api, {"From": PHONE, "Body": "START", "MessageSid": "SM_lift_start"}))
    assert not await texts_stopped(db, BIZ, cid) and not await number_stopped(db, BIZ, PHONE)
    replies = await db.scalars(
        select(Consent.phone).where(Consent.client_id == cid, Consent.source == "reply")
    )
    assert list(replies) == [PHONE, PHONE]


async def test_a_repeated_stop_or_a_start_from_a_number_never_stopped_records_nothing(
    db: AsyncSession,
) -> None:
    cid = await _client_with_phone(db)
    assert not await record_text_reply(db, BIZ, cid, PHONE, stop=False)
    assert await record_text_reply(db, BIZ, cid, PHONE, stop=True)
    assert not await record_text_reply(db, BIZ, cid, PHONE, stop=True)
    replies = await db.scalars(select(Consent.id).where(Consent.client_id == cid))
    assert len(list(replies)) == 1


async def test_two_stops_at_once_record_one(db: AsyncSession) -> None:
    number = "+15145557432"
    recorded = asyncio.Event()

    async def first() -> bool:
        async with SessionLocal() as session:
            changed = await record_text_reply(session, BIZ, None, number, stop=True)
            recorded.set()
            await asyncio.sleep(0.2)
            await session.commit()
            return changed

    async def second() -> bool:
        await asyncio.wait_for(recorded.wait(), 5)
        async with SessionLocal() as session:
            changed = await record_text_reply(session, BIZ, None, number, stop=True)
            await session.commit()
            return changed

    try:
        assert await asyncio.gather(first(), second()) == [True, False]
    finally:
        async with SessionLocal() as cleanup:
            await cleanup.execute(delete(Consent).where(Consent.phone == number))
            await cleanup.commit()


async def test_a_stop_follows_the_number_through_a_merge(
    api: httpx.AsyncClient, as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    sender = await _client_with_phone(db)
    kept = await _client_with_phone(db, phone=OTHER)
    await texted(db, sender)
    ok(await text_in(api, {"From": PHONE, "Body": "STOP", "MessageSid": "SM_merged_away"}))
    merged = await as_owner.post(
        f"/v1/clients/{kept}/merge", json={"from_client_id": sender, "fields": {"phone": "other"}}
    )
    assert merged.status_code == 200, merged.text
    assert merged.json()["phone"] == PHONE and await texts_stopped(db, BIZ, kept)


async def test_a_reply_reaches_an_archived_client_who_still_holds_the_number(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    cid = await _client_with_phone(db)
    await db.execute(
        update(Client)
        .where(Client.id == cid)
        .values(status="inactive", archived_at=clock.now() - timedelta(days=3))
    )
    ok(await text_in(api, {"From": PHONE, "Body": "STOP", "MessageSid": "SM_archived"}))
    msg = await _inbound(db, "SM_archived")
    assert msg is not None
    thread = (await db.execute(select(Thread).where(Thread.id == msg.thread_id))).scalar_one()
    assert thread.client_id == cid and await texts_stopped(db, BIZ, cid)


async def test_a_number_without_an_assigned_destination_is_recorded_unmatched(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    await _client_with_phone(db)
    rival = await factory.business(name="Rival Silent")
    theirs = await factory.client(business=rival)
    theirs.phone = PHONE
    await db.flush()
    ok(
        await text_in(
            api, {"From": PHONE, "To": "+12505550000", "Body": "STOP", "MessageSid": "SM_nobody"}
        )
    )
    assert await _inbound(db, "SM_nobody") is None
    row = await _webhook(db, "SM_nobody")
    assert summary(row)["matched"] is False and summary(row)["opt_out"] is True
    assert not await texts_stopped(db, rival.id, theirs.id)


async def test_a_stop_from_a_number_no_client_holds_is_logged_under_its_business(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    ok(await text_in(api, {"From": OTHER, "Body": "STOP", "MessageSid": "SM_no_client"}))
    row = await _webhook(db, "SM_no_client")
    assert summary(row)["matched"] is False and summary(row)["business_id"] == BIZ
    assert await number_stopped(db, BIZ, OTHER)


async def test_equal_send_times_do_not_make_destination_routing_ambiguous(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory
) -> None:
    ours = await _client_with_phone(db)
    rival = await factory.business(name="Rival Tie")
    theirs = await factory.client(business=rival)
    theirs.phone = PHONE
    at = clock.now()
    await texted(db, ours, at=at)
    await texted(db, theirs.id, business_id=rival.id, at=at)
    ok(await text_in(api, {"From": PHONE, "Body": "hi", "MessageSid": "SM_tie"}))
    incoming = await _inbound(db, "SM_tie")
    assert incoming is not None and incoming.business_id == BIZ
    assert summary(await _webhook(db, "SM_tie"))["matched"] is True


async def test_a_redelivery_is_recorded_once(api: httpx.AsyncClient, db: AsyncSession) -> None:
    cid = await _client_with_phone(db)
    await texted(db, cid)
    payload = {"From": PHONE, "Body": "hi", "MessageSid": "SM_dup"}
    ok(await text_in(api, payload))
    ok(await text_in(api, payload))
    msgs = (
        (await db.execute(select(Message).where(Message.provider_ref == "SM_dup"))).scalars().all()
    )
    assert len(msgs) == 1
    thread = (await db.execute(select(Thread).where(Thread.id == msgs[0].thread_id))).scalar_one()
    assert await unread_count(db, thread) == 1


@pytest.mark.parametrize(
    ("body", "media", "stored"),
    [
        ("", "1", "(Sent an attachment that can't be shown here)"),
        ("Look!", "2", "Look!\n(Sent 2 attachments that can't be shown here)"),
        ("Look!", "0", "Look!"),
        ("Look!", "many", "Look!"),
    ],
)
async def test_a_picture_message_says_what_the_inbox_cannot_show(
    api: httpx.AsyncClient,
    db: AsyncSession,
    push: FakePushSender,
    body: str,
    media: str,
    stored: str,
) -> None:
    db.add(Device(id="dvt_media", business_id=BIZ, user_id="us_dev", token="T", platform="ios"))
    await _client_with_phone(db)
    ok(
        await text_in(
            api, {"From": PHONE, "Body": body, "MessageSid": "SM_media", "NumMedia": media}
        )
    )
    msg = await _inbound(db, "SM_media")
    assert msg is not None and msg.body == stored
    [alert] = push.sent
    assert alert.body == f"Message from Inbound Client: {' '.join(stored.split())}"


async def test_a_nul_in_a_text_is_dropped(api: httpx.AsyncClient, db: AsyncSession) -> None:
    await _client_with_phone(db)
    ok(await text_in(api, {"From": PHONE, "Body": "on\0 my way", "MessageSid": "SM_nul"}))
    msg = await _inbound(db, "SM_nul")
    assert msg is not None and msg.body == "on my way"


async def test_a_body_that_is_not_utf8_is_refused_unsigned(api: httpx.AsyncClient) -> None:
    headers = {"content-type": "application/x-www-form-urlencoded"}
    res = await api.post("/webhooks/sms", content=b"Body=\xff\xfe", headers=headers)
    assert res.status_code == 401


def _signed(data: dict[str, str], url: str | None = None) -> dict[str, str]:
    target = url or f"{get_settings().api_base_url}/webhooks/sms"
    return {"X-Twilio-Signature": twilio_signature(TWILIO_TOKEN, target, list(data.items()))}


def test_the_signature_matches_twilios_documented_example() -> None:
    params = {
        "CallSid": "CA1234567890ABCDE",
        "Caller": "+12349013030",
        "Digits": "1234",
        "From": "+12349013030",
        "To": "+18005551212",
    }
    url = "https://mycompany.com/myapp.php?foo=1&bar=2"
    assert twilio_signature("12345", url, list(params.items())) == "0/KCTR6DLpKmkAf8muzZqo1nDgQ="


async def test_a_non_ascii_signature_is_refused(api: httpx.AsyncClient) -> None:
    body = urlencode({"From": PHONE, "Body": "x", "MessageSid": "SM_latin"}).encode()
    headers = {
        b"X-Twilio-Signature": b"\xe9abc",
        b"content-type": b"application/x-www-form-urlencoded",
    }
    res = await api.post("/webhooks/sms", content=body, headers=headers)
    assert res.status_code == 401


async def test_a_wrong_signature_is_refused(api: httpx.AsyncClient, db: AsyncSession) -> None:
    data = {"From": PHONE, "Body": "x", "MessageSid": "SM_bad"}
    tampered = _signed({**data, "Body": "y"})
    res = await api.post("/webhooks/sms", data=data, headers=tampered)
    assert res.status_code == 401
    elsewhere = _signed(data, "https://attacker.example/webhooks/sms")
    assert (await api.post("/webhooks/sms", data=data, headers=elsewhere)).status_code == 401
    assert (await db.execute(select(Webhook).where(Webhook.id == "twilio_SM_bad"))).first() is None


async def test_a_missing_signature_is_refused(api: httpx.AsyncClient) -> None:
    res = await api.post("/webhooks/sms", data={"From": PHONE, "Body": "x", "MessageSid": "SM_x"})
    assert res.status_code == 401


async def test_a_signed_request_without_a_message_id_is_400(api: httpx.AsyncClient) -> None:
    assert (await text_in(api, {"From": PHONE, "Body": "x"})).status_code == 400


async def test_a_routed_reply_alerts_only_that_business_staff(
    api: httpx.AsyncClient, db: AsyncSession, factory: Factory, push: FakePushSender
) -> None:
    ours = await _client_with_phone(db)
    rival = await factory.business(name="Rival Alerts")
    rival.sms_number = "+12505550888"
    owner = await factory.user()
    await factory.staff(business=rival, user=owner)
    theirs = await factory.client(business=rival, name="Rival Client")
    theirs.phone = PHONE
    db.add_all(
        [
            Device(id="dvt_ours", business_id=BIZ, user_id="us_dev", token="Ours", platform="ios"),
            Device(
                id="dvt_rival",
                business_id=rival.id,
                user_id=owner.id,
                token="Rival",
                platform="ios",
            ),
        ]
    )
    await texted(db, ours, at=clock.now() - timedelta(days=1))
    await texted(db, theirs.id, business_id=rival.id)
    ok(
        await text_in(
            api,
            {"From": PHONE, "To": "+12505550888", "Body": "See you at 3", "MessageSid": "SM_push"},
        )
    )
    [alert] = push.sent
    msg = await _inbound(db, "SM_push")
    assert msg is not None
    assert alert.tokens == ["Rival"] and alert.title == "Rival Alerts"
    assert alert.body == "Message from Rival Client: See you at 3"
    assert alert.data == {
        "type": "message",
        "thread_id": msg.thread_id,
        "client_id": theirs.id,
        "business_id": rival.id,
    }


async def test_an_unmatched_or_repeated_text_alerts_no_one(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    cid = await _client_with_phone(db)
    db.add(Device(id="dvt_quiet", business_id=BIZ, user_id="us_dev", token="T", platform="ios"))
    await db.flush()
    ok(
        await text_in(
            api, {"From": PHONE, "To": "+15145559999", "Body": "hi", "MessageSid": "SM_nomatch"}
        )
    )
    assert push.sent == []
    await texted(db, cid)
    payload = {"From": PHONE, "Body": "x" * 300, "MessageSid": "SM_once"}
    ok(await text_in(api, payload))
    ok(await text_in(api, payload))
    assert len(push.sent) == 1 and push.sent[0].body.endswith("…")
    assert len(push.sent[0].body) < 160


async def test_unassigned_destination_never_routes_to_the_last_sender(
    api: httpx.AsyncClient, db: AsyncSession
) -> None:
    cid = await _client_with_phone(db)
    await texted(db, cid)
    ok(
        await text_in(
            api,
            {
                "From": PHONE,
                "To": "+15145559999",
                "Body": "Private reply",
                "MessageSid": "SM_unassigned",
            },
        )
    )
    assert await _inbound(db, "SM_unassigned") is None
