import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Sequence
from datetime import timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi import Request
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.errors import AppError
from clientbridge.core.ids import new_id
from clientbridge.integrations.locks import RedisLocks, get_locks
from clientbridge.main import app
from clientbridge.models.assistant import Conversation, Proposal, ProposalSubject
from clientbridge.models.billing import Invoice
from clientbridge.models.business import Business
from clientbridge.models.clients import Client, Note
from clientbridge.models.messaging import Message
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Audit
from clientbridge.models.scheduling import Booking
from clientbridge.schemas.proposals import ProposalStep
from clientbridge.services import proposals
from clientbridge.services.assistant import ROUTE_TOOLS, tool_registry
from clientbridge.services.billing import BillingService
from clientbridge.services.consents import record_text_reply
from clientbridge.services.messaging import open_thread
from clientbridge.services.playbooks import PLAYBOOKS_JOB
from clientbridge.services.proposals import (
    NOTIFYING_ROUTES,
    Called,
    RouteCaller,
    contacts_client,
    get_route_caller,
    run_order,
    run_prune_proposals,
)
from tests.conftest import (
    BIZ,
    OWNER_USER,
    STAFF_USER,
    FakeIdentityProvider,
    FakeJobs,
    FakePaymentGateway,
    FakeSmsSender,
    session_token,
)
from tests.helpers import (
    STRIPE,
    card_pay,
    enable_payments,
    new_client,
    replied_stop,
    sent_invoice,
    settle,
)
from tests.helpers import key as retry_key

type Step = dict[str, object]


class FakeLocks:
    """Redis's SET NX as a dict; `expire` stands in for a dead process's lock running out."""

    def __init__(self) -> None:
        self.held: dict[str, str] = {}

    async def acquire(self, key: str, seconds: int) -> str | None:
        if key in self.held:
            return None
        self.held[key] = uuid4().hex
        return self.held[key]

    async def release(self, key: str, token: str) -> None:
        if self.held.get(key) == token:
            del self.held[key]

    def expire(self, key: str) -> None:
        self.held.pop(key, None)


class RecordingCaller:
    """Runs each step through the app as the real caller does, noting the session at each call."""

    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.inner: RouteCaller | None = None
        self.calls: list[tuple[str, str, str]] = []
        self.open_transactions: list[bool] = []
        self.during: Callable[[], Awaitable[None]] | None = None

    async def call(
        self, method: str, path: str, body: dict[str, object], idempotency_key: str
    ) -> Called:
        assert self.inner is not None
        self.calls.append((method, path, idempotency_key))
        self.open_transactions.append(bool(self.db.info.get("atomic")) or self.db.in_transaction())
        if self.during is not None:
            during, self.during = self.during, None
            await during()
        return await self.inner.call(method, path, body, idempotency_key)


@pytest.fixture
async def staff(db: AsyncSession, identities: FakeIdentityProvider) -> dict[str, str]:
    """Staff headers for a test that also acts as the owner, since both share one client."""
    return {"X-Session-Token": await session_token(identities, db, STAFF_USER)}


@pytest.fixture
def locks() -> FakeLocks:
    return FakeLocks()


@pytest.fixture
async def caller(
    api: httpx.AsyncClient,
    db: AsyncSession,
    locks: FakeLocks,
    monkeypatch: pytest.MonkeyPatch,
) -> RecordingCaller:
    recorder = RecordingCaller(db)

    def _caller(request: Request) -> RouteCaller:
        recorder.inner = get_route_caller(request)
        return recorder

    app.dependency_overrides[get_route_caller] = _caller
    app.dependency_overrides[get_locks] = lambda: locks
    monkeypatch.setattr(get_settings(), "assistant_provider", "gemini")
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=True))
    await db.flush()
    return recorder


def remind(invoice_id: str) -> Step:
    return {"route": f"POST /v1/invoices/{invoice_id}/remind", "body": {}}


def text(client_id: str, body: str = "Thanks, see you Tuesday") -> Step:
    return {"route": "POST /v1/messages", "body": {"client_id": client_id, "body": body}}


def note(client_id: str, body: str = "Prefers mornings", question: str | None = None) -> Step:
    step: Step = {
        "route": "POST /v1/notes",
        "body": {"parent_type": "client", "parent_id": client_id, "body": body},
    }
    return step if question is None else {**step, "question": question}


async def propose(
    db: AsyncSession,
    steps: Sequence[Step],
    *,
    subject: tuple[ProposalSubject, str] | None = None,
    conversation: str | None = None,
    business_id: str = BIZ,
) -> str:
    proposal = Proposal(
        id=new_id("proposal"),
        business_id=business_id,
        subject_type=subject[0] if subject else None,
        subject_id=subject[1] if subject else None,
        conversation_id=conversation,
        status="open",
        steps=list(steps),
    )
    db.add(proposal)
    await db.flush()
    return proposal.id


async def follow_up(db: AsyncSession) -> tuple[str, str]:
    invoice_id = await sent_invoice(db, due_at=clock.now() - timedelta(days=10))
    return await propose(db, [remind(invoice_id)], subject=("invoice", invoice_id)), invoice_id


async def conversation(db: AsyncSession, user_id: str) -> str:
    row = Conversation(id=new_id("conversation"), business_id=BIZ, user_id=user_id, turns=[])
    db.add(row)
    await db.flush()
    return row.id


async def stored(db: AsyncSession, proposal_id: str) -> Proposal | None:
    return await db.scalar(
        select(Proposal).where(Proposal.id == proposal_id).execution_options(populate_existing=True)
    )


async def audits(db: AsyncSession, entity_id: str) -> list[tuple[str, str | None]]:
    rows = await db.execute(
        select(Audit.action, Audit.performed_by)
        .where(Audit.entity_id == entity_id)
        .order_by(Audit.created_at, Audit.id)
    )
    return [(action, by) for action, by in rows.tuples()]


async def notes_on(db: AsyncSession, client_id: str) -> int:
    count = await db.scalar(
        select(func.count()).select_from(Note).where(Note.parent_id == client_id)
    )
    return count or 0


def refused(res: httpx.Response, status: int, code: str) -> None:
    assert res.status_code == status, res.text
    assert res.json()["error"] == code


async def test_approving_runs_the_step_through_its_route_once(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, invoice_id = await follow_up(db)
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert res.status_code == 200, res.text
    out = res.json()
    assert out["status"] == "approved" and out["decided_by"] == OWNER_USER
    assert out["source"] == "follow_up" and not out["failed"]
    assert out["steps"][0]["result"]["status"] == 200
    assert caller.calls == [("POST", f"/v1/invoices/{invoice_id}/remind", f"{proposal_id}:0")]
    assert await audits(db, proposal_id) == [("proposal.approve", OWNER_USER)]

    again = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert again.status_code == 200 and again.json()["status"] == "approved"
    assert len(caller.calls) == 1


async def test_an_approved_step_audits_as_the_same_request_made_directly(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, approved_invoice = await follow_up(db)
    direct_invoice = await sent_invoice(db, due_at=clock.now() - timedelta(days=10))
    ok = await as_owner.post(f"/v1/invoices/{direct_invoice}/remind", headers=retry_key())
    assert ok.status_code == 200, ok.text
    assert (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).is_success
    assert await audits(db, approved_invoice) == await audits(db, direct_invoice)
    assert await audits(db, approved_invoice) == [("invoice.remind", OWNER_USER)]


async def test_no_transaction_is_open_while_a_step_runs(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    proposal_id = await propose(db, [note(client_id), note(client_id, "Has a gate code")])
    assert (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).is_success
    assert caller.open_transactions == [False, False]


async def test_staff_cant_approve_playbook_work_or_another_members_conversation(
    as_staff: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    playbook, _ = await follow_up(db)
    refused(await as_staff.post(f"/v1/proposals/{playbook}/approve", json={}), 403, "forbidden")
    client_id = await new_client(db)
    theirs = await propose(db, [note(client_id)], conversation=await conversation(db, OWNER_USER))
    gone = await as_staff.post(f"/v1/proposals/{theirs}/approve", json={})
    refused(gone, 404, "proposal_stale")
    mine = await propose(db, [note(client_id)], conversation=await conversation(db, STAFF_USER))
    res = await as_staff.post(f"/v1/proposals/{mine}/approve", json={})
    assert res.status_code == 200 and res.json()["source"] == "chat"
    assert caller.calls == [("POST", "/v1/notes", f"{mine}:0")]


async def test_approve_refusals(
    as_owner: httpx.AsyncClient,
    unauth: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
) -> None:
    proposal_id, _ = await follow_up(db)
    refused(
        await as_owner.post("/v1/proposals/prp_missing/approve", json={}), 404, "proposal_stale"
    )
    edit = {"edits": [{"step": 3, "text": "Hello"}]}
    bad_step = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit)
    refused(bad_step, 422, "proposal_no_step")
    no_text = {"edits": [{"step": 0, "text": "Hello"}]}
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=no_text),
        422,
        "proposal_no_text",
    )
    assert caller.calls == []
    unauth.headers.pop("X-Session-Token", None)
    assert (await unauth.post(f"/v1/proposals/{proposal_id}/approve", json={})).status_code == 401


async def test_another_business_proposal_is_not_found(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    other = Business(id=new_id("business"), name="Other", slug=f"other-{uuid4().hex[:8]}")
    other.province, other.timezone, other.plan_status = "BC", "America/Vancouver", "active"
    db.add(other)
    await db.flush()
    elsewhere = await propose(db, [{"route": "POST /v1/notes", "body": {}}], business_id=other.id)
    until = (clock.now() + timedelta(days=1)).isoformat()
    bodies = {"approve": {}, "dismiss": {}, "answer": {"text": "Yes"}, "snooze": {"until": until}}
    for action, body in bodies.items():
        res = await as_owner.post(f"/v1/proposals/{elsewhere}/{action}", json=body)
        refused(res, 404, "proposal_stale")
    refused(await as_owner.get(f"/v1/proposals/{elsewhere}"), 404, "proposal_stale")
    many = await as_owner.post("/v1/proposals/approve", json={"ids": [elsewhere]})
    assert many.json() == [{"id": elsewhere, "proposal": None, "error": "proposal_stale"}]
    assert await stored(db, elsewhere) is not None
    assert caller.calls == []


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("POST", "/v1/proposals/approve", {"ids": ["prp_x"]}),
        ("GET", "/v1/proposals/prp_x", None),
        ("POST", "/v1/proposals/prp_x/approve", {}),
        ("POST", "/v1/proposals/prp_x/answer", {"text": "Yes"}),
        ("POST", "/v1/proposals/prp_x/dismiss", None),
        ("POST", "/v1/proposals/prp_x/snooze", {"until": "2026-10-14T17:00:00Z"}),
    ],
)
async def test_every_proposals_route_needs_a_session(
    unauth: httpx.AsyncClient, method: str, path: str, body: dict[str, object] | None
) -> None:
    res = await unauth.request(method, path, json=body, headers={"X-Business-Id": BIZ})
    assert res.status_code == 401, res.text


async def test_the_routes_refuse_while_the_assistant_is_off(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    proposal_id, _ = await follow_up(db)
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=False))
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 403, "assistant_off"
    )
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=True))
    monkeypatch.setattr(get_settings(), "assistant_provider", "")
    refused(await as_owner.get(f"/v1/proposals/{proposal_id}"), 403, "assistant_off")
    many = await as_owner.post("/v1/proposals/approve", json={"ids": [proposal_id]})
    refused(many, 403, "assistant_off")
    monkeypatch.setattr(get_settings(), "assistant_provider", "gemini")
    await db.execute(
        update(Business)
        .where(Business.id == BIZ)
        .values(plan_status="trialing", trial_ends_at=clock.now() - timedelta(days=1))
    )
    refused(await as_owner.get(f"/v1/proposals/{proposal_id}"), 403, "assistant_off")
    lapsed = await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss")
    refused(lapsed, 402, "plan_required")
    assert caller.calls == []


async def test_a_stale_proposal_is_refused_and_leaves(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, invoice_id = await follow_up(db)
    proposal = await stored(db, proposal_id)
    assert proposal is not None
    await db.execute(
        update(Invoice)
        .where(Invoice.id == invoice_id)
        .values(updated_at=proposal.created_at + timedelta(minutes=1))
    )
    assert (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()["stale"] is True
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_stale"
    )
    assert caller.calls == [] and await stored(db, proposal_id) is None


async def test_a_newer_message_in_the_thread_makes_a_reply_stale(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread.id))
    proposal = await stored(db, proposal_id)
    assert proposal is not None
    db.add(
        Message(
            id=new_id("message"),
            business_id=BIZ,
            thread_id=thread.id,
            direction="in",
            body="Actually, can we do Wednesday?",
            status="delivered",
            created_at=proposal.created_at + timedelta(minutes=1),
        )
    )
    await db.flush()
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_stale"
    )
    assert caller.calls == []


async def test_an_expired_reply_is_refused(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread.id))
    proposal = await stored(db, proposal_id)
    assert proposal is not None
    clock.travel(proposal.created_at + timedelta(days=3, minutes=1))
    out = (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()
    assert out["stale"] is True and out["source"] == "reply"
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_stale"
    )


async def test_a_second_approval_during_a_run_is_busy_and_each_step_runs_once(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, _ = await follow_up(db)
    seen: list[httpx.Response] = []

    async def second() -> None:
        seen.append(await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}))
        seen.append(await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss"))

    caller.during = second
    first = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert first.status_code == 200 and first.json()["status"] == "approved"
    refused(seen[0], 409, "proposal_busy")
    refused(seen[1], 409, "proposal_busy")
    assert len(caller.calls) == 1


async def test_a_run_that_died_can_be_approved_again_once_its_lock_expires(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, locks: FakeLocks
) -> None:
    proposal_id, _ = await follow_up(db)
    await locks.acquire(f"proposal:{proposal_id}", 120)
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_busy"
    )
    locks.expire(f"proposal:{proposal_id}")
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert res.status_code == 200 and res.json()["status"] == "approved"
    assert len(caller.calls) == 1 and locks.held == {}


async def test_a_failed_step_is_retried_without_repeating_finished_ones(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, sms: FakeSmsSender
) -> None:
    client_id = await new_client(db)
    await replied_stop(db, client_id)
    proposal_id = await propose(db, [text(client_id), note(client_id)])

    failed = (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()
    assert failed["status"] == "open" and failed["failed"] is True
    assert failed["steps"][0]["result"] == {"status": 409, "error": "texts_stopped"}
    assert failed["steps"][1]["result"]["status"] == 201
    assert [path for _, path, _ in caller.calls] == ["/v1/notes", "/v1/messages"]
    assert sms.sent == []

    client = await db.get(Client, client_id)
    assert client is not None and client.phone is not None
    await record_text_reply(db, BIZ, client_id, client.phone, stop=False)
    done = (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()
    assert done["status"] == "approved" and not done["failed"]
    assert [path for _, path, _ in caller.calls] == ["/v1/notes", "/v1/messages", "/v1/messages"]
    assert await notes_on(db, client_id) == 1
    assert [sent.body for sent in sms.sent] == ["Thanks, see you Tuesday"]


async def test_an_edited_draft_is_sent_as_edited_and_cant_change_after_a_step_runs(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, sms: FakeSmsSender
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread.id))
    edit = {"edits": [{"step": 0, "text": "  Tuesday at 10 works, see you then  "}]}
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit)
    assert res.status_code == 200, res.text
    assert res.json()["steps"][0]["body"]["body"] == "Tuesday at 10 works, see you then"
    assert [sent.body for sent in sms.sent] == ["Tuesday at 10 works, see you then"]
    assert (await stored(db, proposal_id)) is not None
    late = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit)
    refused(late, 409, "proposal_started")
    assert len(sms.sent) == 1


async def test_a_reply_sent_by_hand_expires_the_threads_proposal(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread.id))
    chat = await propose(
        db,
        [text(client_id)],
        subject=("thread", thread.id),
        conversation=await conversation(db, OWNER_USER),
    )
    sent = await as_owner.post("/v1/messages", json={"client_id": client_id, "body": "On my way"})
    assert sent.status_code == 200, sent.text
    assert await stored(db, proposal_id) is None
    assert await stored(db, chat) is not None
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 404, "proposal_stale"
    )


async def test_recording_a_payment_expires_the_invoices_follow_up(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, invoice_id = await follow_up(db)
    paid = await as_owner.post(
        f"/v1/invoices/{invoice_id}/payments",
        json={"amount_cents": 5000, "method": "cash"},
        headers=retry_key(),
    )
    assert paid.status_code == 201, paid.text
    assert await stored(db, proposal_id) is None


async def test_a_client_paying_by_link_expires_the_invoices_follow_up(
    api: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    await enable_payments(db)
    proposal_id, invoice_id = await follow_up(db)
    payment_id = await card_pay(api, db, invoice_id)
    assert await stored(db, proposal_id) is not None
    await settle(api, db, payment_id)
    assert await stored(db, proposal_id) is None


async def test_a_reply_sent_by_hand_while_a_step_runs_leaves_the_run_to_finish(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [note(client_id)], subject=("thread", thread.id))

    async def by_hand() -> None:
        running = await stored(db, proposal_id)
        assert running is not None and running.steps[0]["result"] == {"running": True}
        sent = await as_owner.post("/v1/messages", json={"client_id": client_id, "body": "Done"})
        assert sent.status_code == 200, sent.text

    caller.during = by_hand
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "approved"
    assert res.json()["steps"][0]["result"]["status"] == 201
    assert await audits(db, proposal_id) == [("proposal.approve", OWNER_USER)]
    assert len(caller.calls) == 1


async def test_closing_a_dispute_expires_its_evidence_proposal(
    as_owner: httpx.AsyncClient, api: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    await enable_payments(db)
    invoice_id = await sent_invoice(db)
    payment_id = await card_pay(as_owner, db, invoice_id)
    proposal_id = await propose(db, [note(await new_client(db))], subject=("payment", payment_id))
    ref = await db.scalar(select(Payment.provider_ref).where(Payment.id == payment_id))
    closed = json.dumps(
        {
            "id": f"evt_{uuid4().hex}",
            "type": "charge.dispute.closed",
            "data": {
                "object": {
                    "id": f"du_{uuid4().hex[:12]}",
                    "payment_intent": ref,
                    "amount": 5000,
                    "status": "lost",
                }
            },
        }
    )
    assert (await api.post("/webhooks/stripe", content=closed, headers=STRIPE)).status_code == 200
    assert await stored(db, proposal_id) is None


async def test_approving_several_reminds_each_invoice_once_even_twice_over(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    first, first_invoice = await follow_up(db)
    second, second_invoice = await follow_up(db)
    ids = [first, second, first, "prp_missing"]
    res = await as_owner.post("/v1/proposals/approve", json={"ids": ids})
    assert res.status_code == 200, res.text
    out = res.json()
    assert [row["id"] for row in out] == [first, second, "prp_missing"]
    assert [row["proposal"]["status"] for row in out[:2]] == ["approved", "approved"]
    assert out[2] == {"id": "prp_missing", "proposal": None, "error": "proposal_stale"}

    again = (await as_owner.post("/v1/proposals/approve", json={"ids": [first, second]})).json()
    assert [row["proposal"]["status"] for row in again] == ["approved", "approved"]
    assert sorted(path for _, path, _ in caller.calls) == sorted(
        [f"/v1/invoices/{first_invoice}/remind", f"/v1/invoices/{second_invoice}/remind"]
    )
    assert await audits(db, first_invoice) == [("invoice.remind", OWNER_USER)]


async def test_approving_several_refuses_more_than_fifty_and_staff(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    staff: dict[str, str],
) -> None:
    too_many = await as_owner.post("/v1/proposals/approve", json={"ids": ["prp_x"] * 51})
    assert too_many.status_code == 422
    refused(await as_owner.post("/v1/proposals/approve", json={"ids": []}), 422, "invalid_request")
    proposal_id, _ = await follow_up(db)
    by_staff = await as_owner.post(
        "/v1/proposals/approve", json={"ids": [proposal_id]}, headers=staff
    )
    assert by_staff.status_code == 200
    assert by_staff.json() == [{"id": proposal_id, "proposal": None, "error": "forbidden"}]
    assert caller.calls == []


async def test_dismissing_closes_the_proposal_once(
    as_owner: httpx.AsyncClient,
    staff: dict[str, str],
    db: AsyncSession,
    caller: RecordingCaller,
) -> None:
    proposal_id, _ = await follow_up(db)
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss", headers=staff), 403, "forbidden"
    )
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss")
    assert res.status_code == 200 and res.json()["status"] == "dismissed"
    assert res.json()["decided_by"] == OWNER_USER
    again = await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss")
    assert again.status_code == 200 and again.json()["status"] == "dismissed"
    assert await audits(db, proposal_id) == [("proposal.dismiss", OWNER_USER)]
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_stale"
    )
    approved, _ = await follow_up(db)
    assert (await as_owner.post(f"/v1/proposals/{approved}/approve", json={})).is_success
    refused(await as_owner.post(f"/v1/proposals/{approved}/dismiss"), 409, "proposal_stale")
    assert len(caller.calls) == 1


async def test_snoozing_hides_the_proposal_until_a_time(
    as_owner: httpx.AsyncClient,
    staff: dict[str, str],
    db: AsyncSession,
    caller: RecordingCaller,
) -> None:
    proposal_id, _ = await follow_up(db)
    until = (clock.now() + timedelta(days=1)).isoformat()
    refused(
        await as_owner.post(
            f"/v1/proposals/{proposal_id}/snooze", json={"until": until}, headers=staff
        ),
        403,
        "forbidden",
    )
    for wrong in (clock.now() - timedelta(minutes=1), clock.now() + timedelta(days=31)):
        res = await as_owner.post(
            f"/v1/proposals/{proposal_id}/snooze", json={"until": wrong.isoformat()}
        )
        refused(res, 422, "snooze_out_of_range")
    for _ in range(2):
        res = await as_owner.post(f"/v1/proposals/{proposal_id}/snooze", json={"until": until})
        assert res.status_code == 200, res.text
        assert res.json()["snoozed"] is True and res.json()["status"] == "open"
    assert await audits(db, proposal_id) == [("proposal.snooze", OWNER_USER)] * 2
    clock.travel(clock.now() + timedelta(days=1, minutes=1))
    assert (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()["snoozed"] is False
    assert (await as_owner.post(f"/v1/proposals/{proposal_id}/dismiss")).is_success
    until = (clock.now() + timedelta(days=1)).isoformat()
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/snooze", json={"until": until}),
        409,
        "proposal_stale",
    )


async def test_answering_a_question_saves_it_as_the_steps_text_and_approves(
    as_owner: httpx.AsyncClient,
    staff: dict[str, str],
    db: AsyncSession,
    caller: RecordingCaller,
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    asked = note(client_id, body="?", question="Is there parking at the studio?")
    proposal_id = await propose(db, [asked], subject=("thread", thread.id))
    answer = {"text": "Free parking behind the building"}
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/answer", json=answer, headers=staff),
        403,
        "forbidden",
    )
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/answer", json=answer)
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "approved"
    saved = await db.scalar(select(Note.body).where(Note.parent_id == client_id))
    assert saved == "Is there parking at the studio? Free parking behind the building"
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/answer", json=answer),
        409,
        "proposal_started",
    )
    assert len(caller.calls) == 1
    plain, _ = await follow_up(db)
    refused(
        await as_owner.post(f"/v1/proposals/{plain}/answer", json=answer),
        422,
        "proposal_no_question",
    )
    long = {"text": "x" * 301}
    assert (
        await as_owner.post(f"/v1/proposals/{proposal_id}/answer", json=long)
    ).status_code == 422


async def test_an_answer_that_with_its_question_overfills_a_memory_is_refused_before_it_runs(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    thread = await open_thread(db, BIZ, await new_client(db))
    question = "Q" * 149 + "?"
    asked: Step = {
        "route": "POST /v1/notes",
        "body": {"parent_type": "business", "parent_id": BIZ, "body": ""},
        "question": question,
    }
    proposal_id = await propose(db, [asked], subject=("thread", thread.id))
    url = f"/v1/proposals/{proposal_id}/answer"
    refused(await as_owner.post(url, json={"text": "a" * 160}), 422, "answer_too_long")
    assert caller.calls == []
    res = await as_owner.post(url, json={"text": "a" * 149})
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "approved"
    saved = await db.scalar(
        select(Note.body).where(Note.parent_type == "business", Note.body.startswith("QQQ"))
    )
    assert saved == f"{question} {'a' * 149}"


def test_every_step_that_contacts_a_client_runs_after_the_other_changes() -> None:
    def step(template: str, body: dict[str, object]) -> ProposalStep:
        method, _, path = template.partition(" ")
        filled = "/".join("x1" if part.startswith("{") else part for part in path.split("/"))
        return ProposalStep(route=f"{method} {filled}", body=body)

    outbound = [route for route, (label, _) in ROUTE_TOOLS.items() if label == "outbound"]
    changes = [route for route, (label, _) in ROUTE_TOOLS.items() if label in ("write", "money")]
    silenced: dict[str, object] = {"notify": False, "send_receipt": False, "confirmation": "none"}
    quiet = [step(route, silenced) for route in changes]
    contacting = [step(route, {}) for route in [*outbound, *sorted(NOTIFYING_ROUTES)]]
    order = run_order([*contacting, *quiet])
    assert order == [*range(len(contacting), len(contacting) + len(quiet)), *range(len(contacting))]


def test_the_routes_that_notify_are_those_whose_body_takes_notify() -> None:
    tools = tool_registry(app.router).tools.values()
    taking = {
        tool.route
        for tool in tools
        if tool.route is not None and tool.body is not None and "notify" in tool.body.model_fields
    }
    assert taking == NOTIFYING_ROUTES


def test_a_step_that_tells_the_client_through_another_field_also_runs_last() -> None:
    def contacts(route: str, body: dict[str, object]) -> bool:
        return contacts_client(ProposalStep(route=route, body=body))

    payments = "POST /v1/invoices/in_1/payments"
    assert [
        contacts("POST /v1/invoices", {"send": True}),
        contacts("POST /v1/estimates", {"send": True}),
        contacts(payments, {"method": "cash", "amount_cents": 100}),
        contacts("POST /v1/recurrences", {}),
        contacts("POST /v1/gift-cards", {"recipient": "+15145550100"}),
        contacts("POST /v1/signatures/sig_1/resend?copy=1", {}),
    ] == [True] * 6
    assert [
        contacts("POST /v1/invoices", {}),
        contacts("POST /v1/estimates", {"send": False}),
        contacts(payments, {"method": "cash", "amount_cents": 100, "send_receipt": False}),
        contacts("POST /v1/recurrences", {"confirmation": "none"}),
        contacts("POST /v1/gift-cards", {}),
        contacts("POST /v1/bookings/bk_1/deposit?payment_method_id=default", {}),
    ] == [False] * 6


async def test_a_failed_change_leaves_a_resent_signature_request_unsent(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    resend: Step = {"route": "POST /v1/signatures/sig_missing/resend", "body": {}}
    move: Step = {"route": "PATCH /v1/bookings/bk_missing", "body": {"notify": False}}
    proposal_id = await propose(db, [resend, move, note(client_id)])
    out = (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()
    assert out["failed"] is True
    assert [path for _, path, _ in caller.calls] == ["/v1/bookings/bk_missing"]
    assert out["steps"][0]["result"] is None


async def test_a_long_dispute_evidence_draft_can_be_edited_before_it_is_sent(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    gateway: FakePaymentGateway,
) -> None:
    await enable_payments(db)
    invoice_id = await sent_invoice(db)
    payment_id = await card_pay(as_owner, db, invoice_id)
    await db.execute(
        update(Payment)
        .where(Payment.id == payment_id)
        .values(dispute_status="needs_response", dispute_respond_by=clock.now() + timedelta(days=5))
    )
    evidence: Step = {
        "route": f"POST /v1/payments/{payment_id}/dispute-evidence",
        "body": {"body": "The client booked and attended the visit."},
    }
    proposal_id = await propose(db, [evidence], subject=("payment", payment_id))
    edited = "The client booked, attended and signed for the visit. " * 300
    assert 4000 < len(edited.strip()) <= 20000
    too_long = {"edits": [{"step": 0, "text": "x" * 20001}]}
    long_res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=too_long)
    assert long_res.status_code == 422, long_res.text
    edit = {"edits": [{"step": 0, "text": edited}]}
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit)
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "approved"
    [(_, sent)] = gateway.evidence.values()
    assert sent.summary == edited.strip()


async def test_a_step_outside_the_v1_routes_or_on_the_assistant_never_runs(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    other, _ = await follow_up(db)
    proposal_id = await propose(db, [{"route": f"POST /v1/proposals/{other}/approve", "body": {}}])
    out = (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()
    assert out["failed"] is True
    assert out["steps"][0]["result"] == {"status": 422, "error": "step_refused"}
    assert caller.calls == []


async def test_reading_a_proposal_works_out_its_state(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, _ = await follow_up(db)
    out = (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()
    created = await stored(db, proposal_id)
    assert created is not None
    assert out["source"] == "follow_up" and out["stale"] is False and out["snoozed"] is False
    assert out["expires_at"] is not None
    assert out["expires_at"].startswith((created.created_at + timedelta(days=7)).date().isoformat())


async def test_prune_deletes_expired_and_long_decided_proposals(db: AsyncSession) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    reply = await propose(db, [text(client_id)], subject=("thread", thread.id))
    fresh_reply = await propose(
        db,
        [text(client_id)],
        subject=("thread", (await open_thread(db, BIZ, await new_client(db))).id),
    )
    follow, _ = await follow_up(db)
    decided, _ = await follow_up(db)
    chat = await propose(db, [text(client_id)], conversation=await conversation(db, OWNER_USER))
    now = clock.now()
    await db.execute(
        update(Proposal).where(Proposal.id == reply).values(created_at=now - timedelta(days=4))
    )
    await db.execute(
        update(Proposal)
        .where(Proposal.id == fresh_reply)
        .values(created_at=now - timedelta(days=2))
    )
    await db.execute(
        update(Proposal).where(Proposal.id == follow).values(created_at=now - timedelta(days=8))
    )
    await db.execute(
        update(Proposal)
        .where(Proposal.id == decided)
        .values(
            status="approved",
            created_at=now - timedelta(days=40),
            updated_at=now - timedelta(days=31),
        )
    )
    await db.execute(
        update(Proposal).where(Proposal.id == chat).values(created_at=now - timedelta(days=20))
    )
    assert await run_prune_proposals(db, now) == 3
    left = set(
        await db.scalars(
            select(Proposal.id).where(Proposal.id.in_([reply, fresh_reply, follow, decided, chat]))
        )
    )
    assert left == {fresh_reply, chat}


async def test_prune_deletes_dispute_evidence_past_its_due_date(db: AsyncSession) -> None:
    payment_id = await db.scalar(select(Payment.id).where(Payment.business_id == BIZ).limit(1))
    assert payment_id is not None
    proposal_id = await propose(
        db, [{"route": "POST /v1/notes", "body": {}}], subject=("payment", payment_id)
    )
    await db.execute(
        update(Payment)
        .where(Payment.id == payment_id)
        .values(dispute_respond_by=clock.now() + timedelta(days=2))
    )
    assert await run_prune_proposals(db, clock.now()) == 0
    assert await run_prune_proposals(db, clock.now() + timedelta(days=3)) == 1
    assert await stored(db, proposal_id) is None


async def test_moving_a_booking_and_adding_a_note_replay_on_the_same_key(
    as_owner: httpx.AsyncClient, db: AsyncSession
) -> None:
    client_id = await new_client(db)
    body = {"parent_type": "client", "parent_id": client_id, "body": "Prefers mornings"}
    headers = retry_key()
    first = await as_owner.post("/v1/notes", json=body, headers=headers)
    second = await as_owner.post("/v1/notes", json=body, headers=headers)
    assert first.status_code == second.status_code == 201
    assert first.json() == second.json()
    assert await notes_on(db, client_id) == 1
    assert await audits(db, first.json()["id"]) == [("note.create", OWNER_USER)]

    booking_id = await db.scalar(
        select(Booking.id).where(Booking.business_id == BIZ, Booking.status == "confirmed").limit(1)
    )
    assert booking_id is not None
    patch = {"notify": False}
    headers = retry_key()
    once = await as_owner.patch(f"/v1/bookings/{booking_id}", json=patch, headers=headers)
    twice = await as_owner.patch(f"/v1/bookings/{booking_id}", json=patch, headers=headers)
    assert once.status_code == twice.status_code == 200, once.text
    assert once.json() == twice.json()
    reused = await as_owner.patch(
        f"/v1/bookings/{booking_id}", json={"notify": True}, headers=headers
    )
    refused(reused, 422, "idempotency_key_reused")


async def test_the_claim_lock_is_shared_through_redis(monkeypatch: pytest.MonkeyPatch) -> None:
    key = f"proposal:prp_{uuid4().hex}"
    token = await get_locks().acquire(key, 120)
    assert token is not None
    assert await RedisLocks().acquire(key, 120) is None
    await RedisLocks().release(key, "someone-elses-token")
    assert await RedisLocks().acquire(key, 120) is None
    await RedisLocks().release(key, token)
    again = await RedisLocks().acquire(key, 120)
    assert again is not None
    await RedisLocks().release(key, again)

    monkeypatch.setattr(get_settings(), "redis_url", "redis://127.0.0.1:1/0")
    with pytest.raises(AppError) as refused_lock:
        await RedisLocks().acquire(key, 120)
    assert refused_lock.value.code == "locks_unavailable"
    await RedisLocks().release(key, again)


async def inbound_after(db: AsyncSession, proposal_id: str, thread_id: str, body: str) -> None:
    proposal = await stored(db, proposal_id)
    assert proposal is not None
    db.add(
        Message(
            id=new_id("message"),
            business_id=BIZ,
            thread_id=thread_id,
            direction="in",
            body=body,
            status="delivered",
            created_at=proposal.created_at + timedelta(minutes=1),
        )
    )
    await db.flush()


async def test_a_reminder_sent_by_hand_expires_the_invoices_follow_up(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    proposal_id, invoice_id = await follow_up(db)
    sent = await as_owner.post(f"/v1/invoices/{invoice_id}/remind", headers=retry_key())
    assert sent.status_code == 200, sent.text
    assert await stored(db, proposal_id) is None
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 404, "proposal_stale"
    )
    assert await audits(db, invoice_id) == [("invoice.remind", OWNER_USER)]


async def test_a_failed_reply_goes_stale_when_the_client_writes_again(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, sms: FakeSmsSender
) -> None:
    client_id = await new_client(db)
    await replied_stop(db, client_id)
    thread_id = (await open_thread(db, BIZ, client_id)).id
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread_id))
    failed = (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()
    assert failed["failed"] is True and failed["stale"] is False

    await inbound_after(db, proposal_id, thread_id, "I can't do Tuesday")
    assert (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()["stale"] is True
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}), 409, "proposal_stale"
    )
    assert await stored(db, proposal_id) is None
    assert len(caller.calls) == 1 and sms.sent == []


async def test_a_failed_draft_can_still_be_edited_and_sent(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, sms: FakeSmsSender
) -> None:
    client_id = await new_client(db)
    await replied_stop(db, client_id)
    proposal_id = await propose(db, [text(client_id)])
    assert (await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})).json()["failed"]
    client = await db.get(Client, client_id)
    assert client is not None and client.phone is not None
    await record_text_reply(db, BIZ, client_id, client.phone, stop=False)
    edit = {"edits": [{"step": 0, "text": "Wednesday works too"}]}
    done = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit)
    assert done.status_code == 200, done.text
    assert done.json()["status"] == "approved"
    assert [sent.body for sent in sms.sent] == ["Wednesday works too"]


async def test_a_run_that_died_mid_step_replays_its_request_and_refuses_an_edit(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    proposal_id = await propose(db, [note(client_id)])

    class Died(Exception):
        pass

    body: dict[str, object] = {"parent_type": "client", "parent_id": client_id}

    async def die() -> None:
        assert caller.inner is not None
        sent = {**body, "body": "Prefers mornings"}
        await caller.inner.call("POST", "/v1/notes", sent, f"{proposal_id}:0")
        raise Died

    caller.during = die
    with pytest.raises(Died):
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert await notes_on(db, client_id) == 1
    edit = {"edits": [{"step": 0, "text": "Prefers afternoons"}]}
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json=edit),
        409,
        "proposal_started",
    )
    done = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert done.status_code == 200, done.text
    assert done.json()["status"] == "approved"
    assert done.json()["steps"][0]["result"]["status"] == 201
    assert await notes_on(db, client_id) == 1


async def test_a_step_route_that_crashes_is_recorded_and_the_batch_goes_on(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    crashing, crashing_invoice = await follow_up(db)
    fine, fine_invoice = await follow_up(db)
    remind_invoice = BillingService.remind_invoice

    async def crash(self: BillingService, invoice_id: str, idempotency_key: str | None) -> object:
        if invoice_id == crashing_invoice:
            raise RuntimeError("a bug in remind")
        return await remind_invoice(self, invoice_id, idempotency_key)

    monkeypatch.setattr(BillingService, "remind_invoice", crash)
    one = await as_owner.post(f"/v1/proposals/{crashing}/approve", json={})
    assert one.status_code == 200, one.text
    assert one.json()["failed"] is True
    assert one.json()["steps"][0]["result"]["status"] == 500
    res = await as_owner.post("/v1/proposals/approve", json={"ids": [crashing, fine]})
    assert res.status_code == 200, res.text
    out = res.json()
    assert out[0]["proposal"]["failed"] is True
    assert out[1]["proposal"]["status"] == "approved"
    assert await audits(db, fine_invoice) == [("invoice.remind", OWNER_USER)]
    assert await audits(db, crashing_invoice) == []


async def test_a_step_that_runs_too_long_is_left_running_for_a_retry(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    locks: FakeLocks,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client_id = await new_client(db)
    proposal_id = await propose(db, [note(client_id), note(client_id, "Has a gate code")])
    held: list[int] = []
    acquire = locks.acquire

    async def recording(key: str, seconds: int) -> str | None:
        held.append(seconds)
        return await acquire(key, seconds)

    async def slow() -> None:
        await asyncio.sleep(1)

    monkeypatch.setattr(locks, "acquire", recording)
    monkeypatch.setattr(proposals, "_STEP_SECONDS", 0.05)
    caller.during = slow
    refused(
        await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={}),
        504,
        "proposal_step_timeout",
    )
    running = await stored(db, proposal_id)
    assert running is not None and running.steps[0]["result"] == {"running": True}
    assert locks.held == {}
    # the retry's real route calls get the usual limit, since 50 ms is too short on a busy runner
    monkeypatch.setattr(proposals, "_STEP_SECONDS", 60)
    done = await as_owner.post(f"/v1/proposals/{proposal_id}/approve", json={})
    assert done.status_code == 200 and done.json()["status"] == "approved"
    assert await notes_on(db, client_id) == 2
    # the lock outlasts every step's time limit plus the claim and record around them
    assert held == [2 * 0.05 + 60, 2 * 60 + 60]


async def test_a_step_left_running_reads_as_failed_once_its_runs_lock_has_lapsed(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    step: Step = {**note(client_id), "result": {"running": True}}
    proposal_id = await propose(db, [step])
    hold = timedelta(seconds=60 + 60)
    for age, failed in ((hold - timedelta(seconds=1), False), (hold, True)):
        await db.execute(
            update(Proposal).where(Proposal.id == proposal_id).values(updated_at=clock.now() - age)
        )
        out = (await as_owner.get(f"/v1/proposals/{proposal_id}")).json()
        assert out["failed"] is failed and out["stale"] is False


async def test_a_snooze_cant_outlast_the_proposals_expiry(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    proposal_id = await propose(db, [text(client_id)], subject=("thread", thread.id))
    await db.execute(
        update(Proposal).where(Proposal.id == proposal_id).values(created_at=clock.now())
    )
    url = f"/v1/proposals/{proposal_id}/snooze"
    late = (clock.now() + timedelta(days=7)).isoformat()
    refused(await as_owner.post(url, json={"until": late}), 422, "snooze_out_of_range")
    soon = (clock.now() + timedelta(days=2)).isoformat()
    assert (await as_owner.post(url, json={"until": soon})).json()["snoozed"] is True


async def test_answering_a_question_starts_a_run_for_its_thread(
    as_owner: httpx.AsyncClient, db: AsyncSession, caller: RecordingCaller, jobs: FakeJobs
) -> None:
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    asked = note(client_id, body="?", question="Is there parking at the studio?")
    proposal_id = await propose(db, [asked], subject=("thread", thread.id))
    res = await as_owner.post(f"/v1/proposals/{proposal_id}/answer", json={"text": "Yes"})
    assert res.status_code == 200, res.text
    started = (PLAYBOOKS_JOB, f"playbooks:{BIZ}:{thread.id}:{proposal_id}", (BIZ, thread.id))
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == [started]


def outcomes(caplog: pytest.LogCaptureFixture) -> list[dict[str, object]]:
    return [
        {key: getattr(record, key) for key in ("business", "playbook", "outcome", "age_seconds")}
        for record in caplog.records
        if record.getMessage() == "assistant proposal"
    ]


async def test_each_decided_or_expired_proposal_logs_one_content_free_line(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    caller: RecordingCaller,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="clientbridge.services.proposals")
    clock.freeze()
    approved, approved_invoice = await follow_up(db)
    dismissed, dismissed_invoice = await follow_up(db)
    expired, expired_invoice = await follow_up(db)
    await db.execute(
        update(Invoice)
        .where(Invoice.id.in_([approved_invoice, dismissed_invoice, expired_invoice]))
        .values(updated_at=clock.now() - timedelta(hours=2))
    )
    client_id = await new_client(db)
    thread = await open_thread(db, BIZ, client_id)
    edited = await propose(db, [text(client_id)], subject=("thread", thread.id))
    stopped = await new_client(db)
    await replied_stop(db, stopped)
    failed = await propose(
        db, [text(stopped)], subject=("thread", (await open_thread(db, BIZ, stopped)).id)
    )
    await db.execute(
        update(Proposal)
        .where(Proposal.id.in_([approved, dismissed, expired, edited, failed]))
        .values(created_at=clock.now() - timedelta(hours=1))
    )
    assert (await as_owner.post(f"/v1/proposals/{approved}/approve", json={})).is_success
    assert (await as_owner.post(f"/v1/proposals/{dismissed}/dismiss")).is_success
    secret = {"edits": [{"step": 0, "text": "The gate code is 4821"}]}
    assert (await as_owner.post(f"/v1/proposals/{edited}/approve", json=secret)).is_success
    assert (await as_owner.post(f"/v1/proposals/{failed}/approve", json={})).is_success
    reminded = await as_owner.post(f"/v1/invoices/{expired_invoice}/remind", headers=retry_key())
    assert reminded.status_code == 200, reminded.text
    hour = {"business": BIZ, "age_seconds": 3600}
    assert outcomes(caplog) == [
        {**hour, "playbook": "follow_up", "outcome": "approved"},
        {**hour, "playbook": "follow_up", "outcome": "dismissed"},
        {**hour, "playbook": "reply", "outcome": "edited"},
        {**hour, "playbook": "reply", "outcome": "failed"},
        {**hour, "playbook": "follow_up", "outcome": "expired"},
    ]
    assert "4821" not in caplog.text
