import json
import logging
from datetime import timedelta

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.errors import Undelivered
from clientbridge.integrations.expo import PUSH_BATCH, ExpoPushSender, Push, PushReceiptReport
from clientbridge.models.business import Business, Staff, User
from clientbridge.models.messaging import Delivery
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Device
from clientbridge.models.scheduling import Booking
from clientbridge.schemas.deliveries import PushDelivery, PushReceipts
from clientbridge.services.bookings import run_reap_unpaid_bookings
from clientbridge.services.deliveries import dispatch, enqueue, run_deliveries
from clientbridge.services.notifications import Notifier
from tests.conftest import (
    BIZ,
    Factory,
    FakeEmailSender,
    FakePaymentGateway,
    FakePushSender,
    FakeSmsSender,
)
from tests.helpers import deposit_payment, enable_payments, key, ok, settle

SLUG = "birchbark"
TEAM = {"Own": "us_dev", "Adm": "us_admin", "Die": "us_diego", "Pri": "us_priya"}
NOTE = Push(tokens=["Own"], title="Birchbark", body="Hi", data={"type": "message"})


async def _phones(db: AsyncSession, **users: str) -> None:
    db.add_all(
        Device(
            id=f"dvt_{token}",
            business_id=BIZ,
            user_id=user,
            token=token,
            platform="ios",
            updated_at=clock.now(),
        )
        for token, user in users.items()
    )
    await db.flush()


async def _registered(db: AsyncSession) -> set[str]:
    return set(await db.scalars(select(Device.token).where(Device.business_id == BIZ)))


async def _queue(db: AsyncSession, *tokens: str) -> str:
    note = PushDelivery(message=Push(tokens=list(tokens), title="T", body="B", data={}))
    identity = await enqueue(db, note, key="push:test", business_id=BIZ)
    await db.commit()
    return identity


async def _row(db: AsyncSession, delivery_id: str) -> Delivery:
    row = await db.get(Delivery, delivery_id, populate_existing=True)
    assert row is not None
    return row


async def _check_of(db: AsyncSession, delivery_id: str) -> Delivery | None:
    return await db.scalar(
        select(Delivery)
        .where(Delivery.key == f"push-receipts:{delivery_id}")
        .execution_options(populate_existing=True)
    )


async def _again_of(db: AsyncSession, delivery_id: str) -> Delivery | None:
    return await db.scalar(
        select(Delivery)
        .where(Delivery.key == f"push-again:{delivery_id}")
        .execution_options(populate_existing=True)
    )


async def _due(db: AsyncSession, row: Delivery) -> None:
    row.next_at = clock.now()
    await db.commit()


async def _approvals(db: AsyncSession, *, on: bool) -> None:
    policy = {"approve_new_clients": on}
    await db.execute(update(Business).where(Business.id == BIZ).values(booking_policy=policy))
    await db.flush()


async def _book(
    api: httpx.AsyncClient,
    *,
    staff: str = "st_diego",
    item: str = "it_groom_sm",
    headers: dict[str, str] | None = None,
) -> dict[str, str]:
    body = {
        "item_id": item,
        "staff_id": staff,
        "starts_at": "2026-12-01T16:00:00Z",
        "client": {"name": "Wren Halvorsen", "phone": "+16045550281"},
    }
    result: dict[str, str] = ok(await api.post(f"/book/{SLUG}", json=body, headers=headers)).json()
    return result


def _expo(monkeypatch: pytest.MonkeyPatch, body: object) -> list[httpx.Request]:
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json=body)

    client_type = httpx.AsyncClient

    def client(*, timeout: float) -> httpx.AsyncClient:
        return client_type(transport=httpx.MockTransport(respond), timeout=timeout)

    monkeypatch.setattr(httpx, "AsyncClient", client)
    return requests


async def test_a_push_sounds_goes_at_once_and_names_the_apps_android_channel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests = _expo(monkeypatch, {"data": [{"status": "ok", "id": "tk_1"}]})
    tickets = await ExpoPushSender("push-token").send(NOTE)
    assert tickets.accepted == {"Own": "tk_1"} and tickets.refused == {} and tickets.gone == []
    [request] = requests
    assert str(request.url) == "https://exp.host/--/api/v2/push/send"
    assert json.loads(request.content) == [
        {
            "to": "Own",
            "title": "Birchbark",
            "body": "Hi",
            "data": {"type": "message"},
            "sound": "default",
            "priority": "high",
            "channelId": "alerts",
        }
    ]


async def test_each_ticket_answers_for_its_own_phone(monkeypatch: pytest.MonkeyPatch) -> None:
    _expo(
        monkeypatch,
        {
            "data": [
                {"status": "ok", "id": "tk_1"},
                {"status": "error", "message": "x", "details": {"error": "DeviceNotRegistered"}},
                {"status": "error", "message": "x", "details": {"error": "MessageTooBig"}},
                {"status": "error", "message": "x"},
            ]
        },
    )
    push = Push(tokens=["A", "B", "C", "D"], title="T", body="B", data={})
    tickets = await ExpoPushSender("").send(push)
    assert tickets.accepted == {"A": "tk_1"}
    assert tickets.refused == {"B": "DeviceNotRegistered", "C": "MessageTooBig", "D": "unknown"}
    assert tickets.gone == ["B"]


@pytest.mark.parametrize("body", [{"data": []}, {"errors": [{"code": "FAILED"}]}, {"data": {}}])
async def test_an_answer_that_doesnt_cover_every_phone_is_no_proof_of_sending(
    monkeypatch: pytest.MonkeyPatch, body: object
) -> None:
    _expo(monkeypatch, body)
    with pytest.raises((ValueError, ValidationError)):
        await ExpoPushSender("").send(NOTE)


async def test_receipts_name_the_phones_that_are_gone(monkeypatch: pytest.MonkeyPatch) -> None:
    requests = _expo(
        monkeypatch,
        {
            "data": {
                "tk_1": {"status": "ok"},
                "tk_2": {"status": "error", "details": {"error": "DeviceNotRegistered"}},
                "tk_3": {"status": "error", "details": {"error": "InvalidCredentials"}},
            }
        },
    )
    report = await ExpoPushSender("push-token").receipts(["tk_1", "tk_2", "tk_3", "tk_4"])
    assert report.gone == ["tk_2"]
    assert report.refused == {"tk_2": "DeviceNotRegistered", "tk_3": "InvalidCredentials"}
    assert report.waiting == ["tk_4"]
    [request] = requests
    assert str(request.url) == "https://exp.host/--/api/v2/push/getReceipts"
    assert request.headers["Authorization"] == "Bearer push-token"
    assert json.loads(request.content) == {"ids": ["tk_1", "tk_2", "tk_3", "tk_4"]}


async def test_a_phone_expo_reports_unregistered_is_retired_after_one_send(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev", Old="us_dev")
    push.refusals = {"Old": "DeviceNotRegistered"}
    sent = await _queue(db, "Own", "Old")
    assert await dispatch(db, sent, email, sms, push)
    assert await _registered(db) == {"Own"}
    assert (await _row(db, sent)).state == "accepted"
    check = await _check_of(db, sent)
    assert check is not None
    receipts = PushReceipts.model_validate(check.payload)
    assert list(receipts.tokens.values()) == ["Own"]


async def test_another_refusal_keeps_the_phone_and_is_not_sent_again(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev")
    push.refusals = {"Own": "MessageTooBig"}
    sent = await _queue(db, "Own")
    assert not await dispatch(db, sent, email, sms, push)
    row = await _row(db, sent)
    assert (row.state, row.error, row.next_at) == ("failed", "push_refused", None)
    assert await _again_of(db, sent) is None
    assert await _registered(db) == {"Own"}
    assert await _check_of(db, sent) is None
    assert not await dispatch(db, sent, email, sms, push)
    assert len(push.sent) == 1


async def test_a_phone_sent_to_too_fast_is_tried_again_alone_and_not_forever(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev", Die="us_diego")
    push.refusals = {"Own": "MessageRateExceeded"}
    sent = await _queue(db, "Own", "Die")
    started = clock.now()
    assert await dispatch(db, sent, email, sms, push)
    waits: list[int] = []
    tried = sent
    while (again := await _again_of(db, tried)) is not None:
        assert again.next_at is not None
        waits.append(round((again.next_at - started).total_seconds() / 60))
        tried = again.id
        await _due(db, again)
        assert not await dispatch(db, tried, email, sms, push)
    assert waits == [1, 2, 4]
    assert [p.tokens for p in push.sent] == [["Own", "Die"], ["Own"], ["Own"], ["Own"]]
    assert await _registered(db) == {"Own", "Die"}


async def test_a_phone_tried_again_gets_the_same_push_and_its_own_receipt_check(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev")
    push.refusals = {"Own": "MessageRateExceeded"}
    sent = await _queue(db, "Own")
    assert not await dispatch(db, sent, email, sms, push)
    again = await _again_of(db, sent)
    assert again is not None
    push.refusals = {}
    await _due(db, again)
    assert await dispatch(db, again.id, email, sms, push)
    assert push.sent[0] == push.sent[1]
    assert await _check_of(db, again.id) is not None


async def test_a_phone_gone_by_its_receipt_is_retired_a_quarter_hour_later(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
) -> None:
    await _phones(db, Own="us_dev", Old="us_dev")
    push.gone_later = {"Old"}
    sent = await _queue(db, "Own", "Old")
    started = clock.now()
    assert await dispatch(db, sent, email, sms, push)
    check = await _check_of(db, sent)
    assert check is not None and check.next_at is not None
    wait = check.next_at - started
    assert timedelta(minutes=15) <= wait < timedelta(minutes=16)
    await run_deliveries(db, email, sms, push)
    assert await _registered(db) == {"Own", "Old"}
    check.next_at = clock.now()
    await db.commit()
    await run_deliveries(db, email, sms, push)
    assert await _registered(db) == {"Own"}
    done = await _check_of(db, sent)
    assert done is not None and done.state == "accepted" and done.next_at is None


async def test_a_phone_that_registered_again_since_the_push_is_kept(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    as_owner: httpx.AsyncClient,
) -> None:
    await _phones(db, Old="us_dev")
    push.gone_later = {"Old"}
    sent = await _queue(db, "Old")
    assert await dispatch(db, sent, email, sms, push)
    body = {"token": "Old", "platform": "ios"}
    ok(await as_owner.post("/v1/devices/register", json=body))
    check = await _check_of(db, sent)
    assert check is not None
    check.next_at = clock.now()
    await db.commit()
    await run_deliveries(db, email, sms, push)
    assert await _registered(db) == {"Old"}


async def test_a_new_phone_is_stamped_by_the_clock_its_receipts_are_compared_with(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    before = clock.now()
    ok(await as_owner.post("/v1/devices/register", json={"token": "New", "platform": "ios"}))
    stamped = await db.scalar(select(Device.updated_at).where(Device.token == "New"))
    assert stamped is not None and before <= stamped <= clock.now()


async def test_a_dead_phone_is_retired_whichever_business_its_app_had_open(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    factory: Factory,
) -> None:
    other = await factory.business()
    user = await factory.user()
    db.add(
        Device(id="dvt_moved", business_id=other.id, user_id=user.id, token="Moved", platform="ios")
    )
    await db.flush()
    push.refusals = {"Moved": "DeviceNotRegistered"}
    await dispatch(db, await _queue(db, "Moved"), email, sms, push)
    assert await db.scalar(select(Device.id).where(Device.token == "Moved")) is None


async def test_a_phone_rings_for_every_business_its_person_is_on(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender, factory: Factory
) -> None:
    await _approvals(db, on=False)
    other = await factory.business()
    for user_id in ("us_dev", "us_priya"):
        user = await db.get(User, user_id)
        assert user is not None
        await factory.staff(business=other, user=user)
    stranger = await factory.user()
    await factory.staff(business=other, user=stranger)
    for token, user_id in (("Own", "us_dev"), ("Pri", "us_priya"), ("Str", stranger.id)):
        db.add(
            Device(
                id=f"dvt_{token}",
                business_id=other.id,
                user_id=user_id,
                token=token,
                platform="ios",
            )
        )
    await db.flush()
    await _book(api)
    [alert] = push.sent
    # Priya manages the other business, but is staff here and not on this visit
    assert alert.tokens == ["Own"]
    assert (alert.title, alert.data["business_id"]) == ("Birchbark Pet Studio", BIZ)


async def test_a_removed_member_hears_nothing_more_of_that_business(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(api)
    await db.execute(update(Staff).where(Staff.id == "st_diego").values(status="removed"))
    await db.flush()
    push.sent.clear()
    ok(await api.post(f"/manage/{booked['manage_token']}/cancel", headers=key()))
    await run_deliveries(db, FakeEmailSender(), FakeSmsSender(), push)
    assert [sorted(p.tokens) for p in push.sent] == [["Adm", "Own"]]


async def test_an_online_cancel_alerts_the_member_and_the_managers_once(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(api)
    push.sent.clear()
    headers = key()
    for _ in range(2):
        ok(await api.post(f"/manage/{booked['manage_token']}/cancel", headers=headers))
    await run_deliveries(db, FakeEmailSender(), FakeSmsSender(), push)
    [alert] = push.sent
    assert sorted(alert.tokens) == ["Adm", "Die", "Own"]
    assert alert.body == (
        "Canceled online by Wren Halvorsen: Full Groom — Small Dog, "
        "Tuesday, December 1 at 9:00 a.m."
    )
    assert alert.data == {
        "type": "booking_canceled",
        "booking_id": booked["booking_id"],
        "business_id": BIZ,
    }


async def test_a_cancel_staff_make_alerts_no_one(
    as_owner: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(as_owner)
    push.sent.clear()
    path = f"/v1/bookings/{booked['booking_id']}"
    ok(await as_owner.patch(path, json={"status": "canceled"}))
    await run_deliveries(db, FakeEmailSender(), FakeSmsSender(), push)
    assert push.sent == []


async def test_a_request_canceled_before_its_deposit_was_never_staffs_to_hear_of(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await enable_payments(db)
    await _approvals(db, on=True)
    await _phones(db, **TEAM)
    asked = await _book(api, item="it_groom_lg")
    ok(await api.post(f"/manage/{asked['manage_token']}/cancel", headers=key()))
    await run_deliveries(db, FakeEmailSender(), FakeSmsSender(), push)
    assert push.sent == []


async def test_receipts_expo_cant_answer_yet_are_asked_for_again(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _phones(db, Own="us_dev")
    sent = await _queue(db, "Own")
    assert await dispatch(db, sent, email, sms, push)
    check = await _check_of(db, sent)
    assert check is not None
    check.next_at = clock.now()
    await db.commit()

    async def down(_: object) -> list[str]:
        raise Undelivered("connection_unavailable", retry=True)

    monkeypatch.setattr(push, "receipts", down)
    await run_deliveries(db, email, sms, push)
    row = await _row(db, check.id)
    assert row.state == "queued" and row.next_at is not None and row.next_at > clock.now()
    assert len(push.sent) == 1


async def _sent_check(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> Delivery:
    sent = await _queue(db, "Own")
    assert await dispatch(db, sent, email, sms, push)
    check = await _check_of(db, sent)
    assert check is not None
    await _due(db, check)
    return check


@pytest.mark.parametrize("failure", [503, "timeout"])
async def test_a_failed_receipt_check_is_asked_again_as_it_repeats_nothing(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    monkeypatch: pytest.MonkeyPatch,
    failure: int | str,
) -> None:
    await _phones(db, Own="us_dev")
    check = await _sent_check(db, email, sms, push)
    request = httpx.Request("POST", "https://exp.host")

    async def down(_: object) -> PushReceiptReport:
        if isinstance(failure, int):
            response = httpx.Response(failure, request=request)
            raise httpx.HTTPStatusError("down", request=request, response=response)
        raise httpx.ReadTimeout("slow", request=request)

    with monkeypatch.context() as patch:
        patch.setattr(push, "receipts", down)
        await run_deliveries(db, email, sms, push)
    row = await _row(db, check.id)
    assert row.state == "queued" and row.next_at is not None
    push.gone_later = {"Own"}
    await _due(db, row)
    await run_deliveries(db, email, sms, push)
    assert await _registered(db) == set()


async def test_a_receipt_check_cut_off_by_a_restart_is_asked_again(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev")
    check = await _sent_check(db, email, sms, push)
    check.state, check.claim = "sending", "lost"
    await db.commit()
    push.gone_later = {"Own"}
    await run_deliveries(db, email, sms, push)
    assert await _registered(db) == set()
    assert (await _row(db, check.id)).state == "accepted"


async def test_receipts_still_missing_are_asked_for_again_for_an_hour(
    db: AsyncSession, email: FakeEmailSender, sms: FakeSmsSender, push: FakePushSender
) -> None:
    await _phones(db, Own="us_dev")
    push.unanswered = {"Own"}
    check = await _sent_check(db, email, sms, push)
    await run_deliveries(db, email, sms, push)
    row = await _row(db, check.id)
    assert (row.state, row.error) == ("queued", "receipts_pending")
    assert row.next_at is not None and row.next_at > clock.now() + timedelta(minutes=14)
    clock.travel(clock.now() + timedelta(hours=1))
    await run_deliveries(db, email, sms, push)
    assert (await _row(db, check.id)).state == "accepted"


async def test_what_a_receipt_refuses_is_logged(
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    await _phones(db, Own="us_dev")
    await _sent_check(db, email, sms, push)

    async def refused(tickets: list[str]) -> PushReceiptReport:
        return PushReceiptReport(refused=dict.fromkeys(tickets, "InvalidCredentials"))

    monkeypatch.setattr(push, "receipts", refused)
    with caplog.at_level(logging.WARNING):
        await run_deliveries(db, email, sms, push)
    assert "InvalidCredentials" in caplog.text
    assert await _registered(db) == {"Own"}


async def test_a_large_teams_phones_go_in_batches_expo_takes(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=False)
    many = {f"Own{n:03}": "us_dev" for n in range(PUSH_BATCH + 1)}
    await _phones(db, **many)
    await _book(api)
    assert sorted(len(p.tokens) for p in push.sent) == [1, PUSH_BATCH]
    assert {token for p in push.sent for token in p.tokens} == set(many)


async def test_an_online_booking_alerts_its_member_and_the_managers_once(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    headers = key()
    booked = await _book(api, headers=headers)
    assert await _book(api, headers=headers) == booked
    [alert] = push.sent
    assert sorted(alert.tokens) == ["Adm", "Die", "Own"]
    assert alert.title == "Birchbark Pet Studio"
    assert alert.body == (
        "Booked online by Wren Halvorsen: Full Groom — Small Dog, Tuesday, December 1 at 9:00 a.m."
    )
    assert alert.data == {
        "type": "booking",
        "booking_id": booked["booking_id"],
        "business_id": BIZ,
    }


async def test_a_request_alerts_staff_as_one_to_answer(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await _approvals(db, on=True)
    await _phones(db, **TEAM)
    await _book(api)
    [alert] = push.sent
    assert alert.body.startswith("Booking request from Wren Halvorsen: Full Groom — Small Dog, ")


async def test_a_request_waiting_on_its_deposit_alerts_staff_once_it_lands(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await enable_payments(db)
    await _approvals(db, on=True)
    await _phones(db, **TEAM)
    asked = await _book(api, item="it_groom_lg")
    assert asked["status"] == "pending" and push.sent == []
    payment_id = await deposit_payment(db, asked["booking_id"])
    await settle(api, db, payment_id, "evt_request_deposit")
    await settle(api, db, payment_id, "evt_request_deposit_again")
    alerts = [p for p in push.sent if p.data["type"] == "booking"]
    assert [sorted(p.tokens) for p in alerts] == [["Adm", "Die", "Own"]]
    assert alerts[0].body.startswith("Booking request from Wren Halvorsen: ")
    assert alerts[0].data["booking_id"] == asked["booking_id"]


async def test_an_instant_booking_waiting_on_its_deposit_alerts_staff_once_it_lands(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await enable_payments(db)
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(api, item="it_groom_lg")
    assert booked["status"] == "confirmed" and push.sent == []
    payment_id = await deposit_payment(db, booked["booking_id"])
    await settle(api, db, payment_id, "evt_instant_deposit")
    await settle(api, db, payment_id, "evt_instant_deposit_again")
    alerts = [p for p in push.sent if p.data["type"] == "booking"]
    assert [sorted(p.tokens) for p in alerts] == [["Adm", "Die", "Own"]]
    assert alerts[0].body.startswith("Booked online by Wren Halvorsen: ")
    assert alerts[0].data["booking_id"] == booked["booking_id"]
    assert [p.data["type"] for p in push.sent].count("payment") == 1


async def test_an_instant_booking_released_unpaid_was_never_staffs_to_hear_of(
    api: httpx.AsyncClient,
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    push: FakePushSender,
    gateway: FakePaymentGateway,
) -> None:
    await enable_payments(db)
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(api, item="it_groom_lg")
    hour_ago = clock.now() - timedelta(hours=1)
    await db.execute(
        update(Booking).where(Booking.id == booked["booking_id"]).values(created_at=hour_ago)
    )
    notifier = Notifier(email, sms, push)
    assert await run_reap_unpaid_bookings(db, gateway, notifier, clock.now()) >= 1
    await run_deliveries(db, email, sms, push)
    released = await db.get(Booking, booked["booking_id"], populate_existing=True)
    assert released is not None and released.status == "canceled"
    assert [p for p in push.sent if p.data["type"].startswith("booking")] == []


async def test_a_payments_amount_reaches_only_the_managers(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await enable_payments(db)
    await _approvals(db, on=False)
    await _phones(db, **TEAM)
    booked = await _book(api, item="it_groom_lg")
    payment_id = await deposit_payment(db, booked["booking_id"])
    await settle(api, db, payment_id)
    [alert] = [p for p in push.sent if p.data["type"] == "payment"]
    assert sorted(alert.tokens) == ["Adm", "Own"]
    assert alert.body.startswith("Payment received: $")
    assert alert.data == {"type": "payment", "payment_id": payment_id, "business_id": BIZ}


async def test_an_online_order_alerts_everyone_who_packs_it_without_its_price(
    api: httpx.AsyncClient, db: AsyncSession, push: FakePushSender
) -> None:
    await enable_payments(db)
    await _phones(db, **TEAM)
    body = {
        "client": {"name": "Online Shopper", "phone": "+16045550282"},
        "lines": [{"item_id": "it_brush", "quantity": 1}],
    }
    placed = ok(await api.post(f"/book/{SLUG}/shop/orders", json=body, headers=key())).json()
    payment_id = await db.scalar(select(Payment.id).where(Payment.order_id == placed["order_id"]))
    assert payment_id is not None
    await settle(api, db, payment_id)
    [alert] = push.sent
    assert sorted(alert.tokens) == sorted(TEAM)
    assert alert.body == "Online order paid, for pickup"
    assert alert.data == {
        "type": "order",
        "order_id": placed["order_id"],
        "business_id": BIZ,
    }
