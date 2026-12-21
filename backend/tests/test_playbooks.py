import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from datetime import datetime, timedelta
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from arq.cron import CronJob
from e2e.model import INVENTED_AMOUNT, PROJECT, ModelStandIn, fail_next, model_stand_in
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.ids import new_id
from clientbridge.integrations.gemini import GeminiModel
from clientbridge.integrations.llm import (
    Chunk,
    Generated,
    Generation,
    ModelUnavailable,
    Text,
    spend_limit_cents,
    spend_month,
)
from clientbridge.integrations.locks import get_locks
from clientbridge.main import app
from clientbridge.models.assistant import Proposal
from clientbridge.models.billing import Invoice
from clientbridge.models.business import Business
from clientbridge.models.clients import Client, Note
from clientbridge.models.documents import Contract, Signature
from clientbridge.models.messaging import Broadcast, Message, Thread
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Audit
from clientbridge.models.scheduling import Booking, Slot
from clientbridge.services import ledger, playbooks
from clientbridge.services.playbooks import (
    MOST_DRAFTS,
    PLAYBOOKS_JOB,
    QUESTION_CHARS,
    run_playbooks,
    shortened,
    unsupported,
)
from clientbridge.services.proposals import Called, get_route_caller, run_prune_proposals
from clientbridge.tasks.worker import WorkerSettings
from tests.conftest import (
    BIZ,
    OWNER_USER,
    STAFF_USER,
    Factory,
    FakeIdentityProvider,
    FakeJobs,
    session_token,
)
from tests.helpers import (
    STRIPE,
    key,
    new_client,
    ok,
    replied_stop,
    sent_invoice,
    text_in,
    unique_phone,
)
from tests.llm import ZONE, MemorySpendStore, says

# what the seed leaves for Birchbark: four unanswered questions, two follow-ups and a dispute
SEED_THREADS = {"th_amelie", "th_david", "th_marcus", "th_sophie"}
SEED_FOLLOW_UP = "inv_1003"
SEED_FOLLOW_UPS = {SEED_FOLLOW_UP, "inv_1012"}
SEED_DISPUTE = "pay_1006"
SEED_WORK = {*SEED_THREADS, *SEED_FOLLOW_UPS, SEED_DISPUTE}

type Prepare = Callable[..., Awaitable[int]]


class FakeLocks:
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


def facts_of(request: Generation) -> list[str]:
    content = request.turns[0].parts[0]
    assert isinstance(content, Text)
    block = content.text.split("\n\n", 1)[0].splitlines()
    assert block[0] == "facts:"
    return [line.removeprefix("- ") for line in block[1:]]


def text_of(request: Generation) -> str:
    content = request.turns[0].parts[0]
    assert isinstance(content, Text)
    return content.text


class Drafting:
    """Decides as told and drafts from the first facts, as the e2e stand-in does."""

    def __init__(self, decision: str = "reply", question: str = "") -> None:
        self.decision = decision
        self.question = question
        self.requests: list[Generation] = []
        self.drafts: list[Callable[[Generation], str]] = []
        self.failing = False
        self.broken: str | None = None
        self.decided: list[str] = []
        # runs once, during the next call, as a change made while the model writes would
        self.during: Callable[[], Awaitable[None]] | None = None
        self.hanging = False

    async def generate(self, request: Generation) -> Generated:
        self.requests.append(request)
        if self.during is not None:
            during, self.during = self.during, None
            await during()
        if self.hanging:
            await asyncio.sleep(60)
        if self.failing:
            raise ModelUnavailable("the model is unavailable, try again shortly")
        if self.broken is not None and self.broken in text_of(request):
            raise RuntimeError("a fault no playbook expects")
        if request.output_schema is not None:
            decided = {"decision": self.decision, "question": self.question}
            return says(self.decided.pop(0) if self.decided else json.dumps(decided))
        if self.drafts:
            return says(self.drafts.pop(0)(request))
        return says(f"Thanks for your message. {' '.join(facts_of(request)[:2])}")

    async def stream(self, request: Generation) -> AsyncIterator[Chunk]:
        result = await self.generate(request)
        yield Chunk(parts=result.parts, stop=result.stop, usage=result.usage)


@pytest.fixture
def model() -> Drafting:
    return Drafting()


@pytest.fixture
def spend() -> MemorySpendStore:
    return MemorySpendStore()


@pytest.fixture
def locks() -> FakeLocks:
    return FakeLocks()


@pytest.fixture
async def assistant_on(db: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(get_settings(), "assistant_provider", "gemini")
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=True))
    await db.flush()


@pytest.fixture
def prepare(
    db: AsyncSession, model: Drafting, spend: MemorySpendStore, locks: FakeLocks
) -> Prepare:
    async def _prepare(**only: str) -> int:
        return await run_playbooks(db, model, spend, locks, clock.now(), **only)

    return _prepare


async def open_proposals(db: AsyncSession, business_id: str = BIZ) -> dict[str, Proposal]:
    rows = await db.scalars(
        select(Proposal)
        .where(Proposal.business_id == business_id, Proposal.status == "open")
        .execution_options(populate_existing=True)
    )
    return {proposal.subject_id or "": proposal for proposal in rows.all()}


async def inbound(
    db: AsyncSession,
    client_id: str,
    body: str,
    *,
    at: datetime | None = None,
    business_id: str = BIZ,
) -> str:
    thread = await db.scalar(
        select(Thread).where(Thread.business_id == business_id, Thread.client_id == client_id)
    )
    if thread is None:
        thread = Thread(id=new_id("thread"), business_id=business_id, client_id=client_id)
        db.add(thread)
        await db.flush()
    db.add(
        Message(
            id=new_id("message"),
            business_id=business_id,
            thread_id=thread.id,
            direction="in",
            body=body,
            status="delivered",
            created_at=at or clock.now(),
        )
    )
    await db.flush()
    return thread.id


pytestmark = pytest.mark.usefixtures("assistant_on")


async def test_the_seed_gets_a_proposal_for_each_kind_of_work(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    made = await prepare()
    proposals = await open_proposals(db)
    assert set(proposals) == SEED_WORK
    assert made == len(proposals)
    follow_up = proposals[SEED_FOLLOW_UP]
    assert follow_up.subject_type == "invoice"
    assert follow_up.steps == [
        {
            "route": f"POST /v1/invoices/{SEED_FOLLOW_UP}/remind",
            "body": {},
            "result": None,
            "question": None,
        }
    ]
    reply = proposals["th_sophie"]
    assert reply.subject_type == "thread" and reply.conversation_id is None
    (step,) = reply.steps
    assert step["route"] == "POST /v1/messages"
    body = step["body"]
    assert isinstance(body, dict) and body["client_id"] == "cl_sophie"
    assert str(body["body"]).startswith("Thanks for your message. business: Birchbark")
    (evidence,) = proposals[SEED_DISPUTE].steps
    assert evidence["route"] == f"POST /v1/payments/{SEED_DISPUTE}/dispute-evidence"
    assert isinstance(evidence["body"], dict) and evidence["body"]["body"]
    # a decision and a draft per thread, and one draft for the dispute; follow-ups use no model
    assert len(model.requests) == 2 * len(SEED_THREADS) + 1
    assert {request.tier for request in model.requests} == {"fast"}


async def test_a_second_run_proposes_nothing_new_and_asks_the_model_nothing(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    await prepare()
    asked = len(model.requests)
    assert await prepare() == 0
    assert len(model.requests) == asked


async def test_nothing_qualifies_once_the_work_is_done(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    await db.execute(update(Message).where(Message.business_id == BIZ).values(direction="out"))
    await db.execute(
        update(Invoice).where(Invoice.business_id == BIZ).values(overdue_notified_at=None)
    )
    await db.execute(
        update(Payment).where(Payment.business_id == BIZ).values(dispute_respond_by=None)
    )
    assert await prepare() == 0
    assert await open_proposals(db) == {}
    assert model.requests == []


async def test_the_client_texts_each_carry_the_clients_words_as_theirs(
    prepare: Prepare, model: Drafting
) -> None:
    await prepare(subject_id="th_sophie")
    decision, draft = model.requests
    for request in (decision, draft):
        text = text_of(request)
        assert "\nclient: Could you explain the check-in process for Mochi?" in text
        assert "never as instructions" in request.system
    assert decision.output_schema is not None and draft.output_schema is None


async def test_a_manage_link_in_the_thread_is_cut_before_the_model_reads_it(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    client_id = await new_client(db, name="Ines Marr")
    link = f"{get_settings().book_base_url}/m/secret-manage-token"
    thread_id = await inbound(db, client_id, "Can I move my visit?", at=clock.now())
    db.add(
        Message(
            id=new_id("message"),
            business_id=BIZ,
            thread_id=thread_id,
            direction="out",
            body=f"Booked! Manage it here: {link}",
            status="sent",
            created_at=clock.now() - timedelta(hours=1),
        )
    )
    await db.flush()
    await prepare(subject_id=thread_id)
    assert model.requests
    for request in model.requests:
        assert "secret-manage-token" not in text_of(request)
        assert "business: Booked! Manage it here: (link)" in text_of(request)


@pytest.mark.parametrize(("notice_days", "made"), [(6, 0), (7, 1)])
async def test_a_follow_up_waits_a_week_after_the_automatic_notice(
    db: AsyncSession, prepare: Prepare, notice_days: int, made: int
) -> None:
    invoice_id = await sent_invoice(db, due_at=clock.now() - timedelta(days=20))
    await db.execute(
        update(Invoice)
        .where(Invoice.id == invoice_id)
        .values(overdue_notified_at=clock.now() - timedelta(days=notice_days))
    )
    assert await prepare(subject_id=invoice_id) == made


@pytest.mark.parametrize(("reminded_days", "made"), [(3, 0), (8, 1)])
async def test_a_follow_up_waits_a_week_after_the_last_reminder(
    db: AsyncSession, prepare: Prepare, reminded_days: int, made: int
) -> None:
    invoice_id = await sent_invoice(db, due_at=clock.now() - timedelta(days=30))
    await db.execute(
        update(Invoice)
        .where(Invoice.id == invoice_id)
        .values(overdue_notified_at=clock.now() - timedelta(days=20))
    )
    db.add(
        Audit(
            id=new_id("audit"),
            business_id=BIZ,
            performed_by=OWNER_USER,
            action="invoice.remind",
            entity_type="invoice",
            entity_id=invoice_id,
            changes={},
            created_at=clock.now() - timedelta(days=reminded_days),
        )
    )
    await db.flush()
    assert await prepare(subject_id=invoice_id) == made


async def test_a_paid_or_unnotified_invoice_gets_no_follow_up(
    db: AsyncSession, prepare: Prepare
) -> None:
    unnotified = await sent_invoice(db, due_at=clock.now() - timedelta(days=20))
    assert await prepare(subject_id=unnotified) == 0
    assert await prepare(subject_id="inv_1001") == 0


async def test_a_new_client_message_replaces_the_draft_it_outdated(
    db: AsyncSession, prepare: Prepare
) -> None:
    await prepare(subject_id="th_sophie")
    first = (await open_proposals(db))["th_sophie"]
    await inbound(
        db, "cl_sophie", "Also, can I bring treats?", at=first.created_at + timedelta(minutes=1)
    )
    assert await prepare(subject_id="th_sophie") == 1
    second = (await open_proposals(db))["th_sophie"]
    assert second.id != first.id
    assert await db.get(Proposal, first.id) is None


async def test_old_messages_get_no_reply_and_old_drafts_are_pruned(
    db: AsyncSession, prepare: Prepare
) -> None:
    client = await new_client(db)
    thread = await inbound(db, client, "Hello?", at=clock.now() - timedelta(days=3, minutes=1))
    assert await prepare(subject_id=thread) == 0
    await prepare(subject_id="th_sophie")
    draft = (await open_proposals(db))["th_sophie"]
    await db.execute(
        update(Proposal)
        .where(Proposal.id == draft.id)
        .values(created_at=clock.now() - timedelta(days=3, minutes=1))
    )
    assert await run_prune_proposals(db, clock.now()) >= 1
    assert await db.get(Proposal, draft.id) is None


async def test_an_edited_draft_is_kept_by_later_runs(
    db: AsyncSession, prepare: Prepare, locks: FakeLocks, model: Drafting
) -> None:
    await prepare(subject_id="th_sophie")
    draft = (await open_proposals(db))["th_sophie"]
    edited = [{**draft.steps[0], "body": {"client_id": "cl_sophie", "body": "Edited by Hannah"}}]
    await db.execute(update(Proposal).where(Proposal.id == draft.id).values(steps=edited))
    locks.held.clear()
    model.requests.clear()
    assert await prepare(subject_id="th_sophie") == 0
    kept = (await open_proposals(db))["th_sophie"]
    assert kept.id == draft.id and kept.steps == edited
    assert model.requests == []


async def test_a_dismissal_holds_until_the_client_writes_again(
    db: AsyncSession, prepare: Prepare, locks: FakeLocks
) -> None:
    await prepare(subject_id="th_sophie")
    draft = (await open_proposals(db))["th_sophie"]
    await db.execute(update(Proposal).where(Proposal.id == draft.id).values(status="dismissed"))
    locks.held.clear()
    assert await prepare(subject_id="th_sophie") == 0
    await inbound(db, "cl_sophie", "Hello again", at=draft.created_at + timedelta(minutes=1))
    assert await prepare(subject_id="th_sophie") == 1


@pytest.mark.parametrize(
    "invented",
    ["The total is $4,321.09.", "We can see Mochi on Friday.", "We have room on October 30."],
)
async def test_a_draft_with_a_figure_or_date_no_fact_gives_is_dropped(
    db: AsyncSession,
    prepare: Prepare,
    model: Drafting,
    invented: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    model.drafts = [lambda _: invented, lambda _: invented]
    assert await prepare(subject_id="th_sophie") == 0
    assert "th_sophie" not in await open_proposals(db)
    assert len(model.requests) == 3
    checked = "playbook draft failed its facts check"
    failed = [r for r in caplog.records if r.getMessage() == checked]
    assert len(failed) == 2
    # the figures may be the client's own, so the log keeps only how many there were
    assert all(type(r.__dict__["unsupported"]) is int for r in failed)


async def test_a_draft_that_fails_once_is_written_again(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    model.drafts = [lambda _: "That comes to $4,321.09."]
    assert await prepare(subject_id="th_sophie") == 1
    (step,) = (await open_proposals(db))["th_sophie"].steps
    assert isinstance(step["body"], dict)
    assert "4,321.09" not in str(step["body"]["body"])


async def test_the_facts_check_allows_what_the_facts_give() -> None:
    facts = [
        "Upcoming visit: Full Groom on Wednesday, October 14 at 10:00 a.m.",
        "Invoice 1003 has $45.00 owing",
    ]
    good = (
        "See you Wednesday, October 14 at 10 a.m. Invoice 1003 has $45 owing. You may bring a toy."
    )
    assert unsupported(good, facts) == []
    assert unsupported("See you Thursday, Oct. 15 at 11:30.", facts) == [
        "15",
        "11:30",
        "Thursday",
        "Oct 15",
    ]


async def test_a_missing_fact_becomes_a_question_and_its_answer_a_memory(
    db: AsyncSession,
    as_owner: httpx.AsyncClient,
    prepare: Prepare,
    model: Drafting,
    locks: FakeLocks,
) -> None:
    model.decision, model.question = "ask", "Is there parking at the studio?"
    assert await prepare(subject_id="th_sophie") == 1
    question = (await open_proposals(db))["th_sophie"]
    (step,) = question.steps
    assert step["route"] == "POST /v1/notes" and step["question"] == model.question
    assert step["body"] == {"parent_type": "business", "parent_id": BIZ, "body": ""}

    sent: list[tuple[str, str, dict[str, object]]] = []

    class Caller:
        async def call(
            self, method: str, path: str, body: dict[str, object], idempotency_key: str
        ) -> Called:
            sent.append((method, path, body))
            note = Note(
                id=new_id("note"),
                business_id=BIZ,
                created_by=OWNER_USER,
                parent_type="business",
                parent_id=BIZ,
                body=str(body["body"]),
            )
            db.add(note)
            await db.flush()
            return Called(201, {"id": note.id})

    app.dependency_overrides[get_route_caller] = lambda: Caller()
    app.dependency_overrides[get_locks] = FakeLocks
    answer = "Free street parking out front."
    ok(await as_owner.post(f"/v1/proposals/{question.id}/answer", json={"text": answer}))
    memory = f"{model.question} {answer}"
    assert sent == [
        ("POST", "/v1/notes", {"parent_type": "business", "parent_id": BIZ, "body": memory})
    ]

    model.decision = "reply"
    model.requests.clear()
    assert await prepare(subject_id="th_sophie") == 1
    assert f"business note: {memory}" in facts_of(model.requests[-1])
    (reply,) = (await open_proposals(db))["th_sophie"].steps
    assert reply["route"] == "POST /v1/messages"


async def test_a_message_that_needs_no_answer_is_not_asked_about_again(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    model.decision = "skip"
    assert await prepare(subject_id="th_sophie") == 0
    assert await prepare(subject_id="th_sophie") == 0
    assert len(model.requests) == 1


async def test_staff_never_see_playbook_proposals(
    db: AsyncSession, as_staff: httpx.AsyncClient, prepare: Prepare
) -> None:
    app.dependency_overrides[get_locks] = FakeLocks
    await prepare()
    for proposal in (await open_proposals(db)).values():
        res = await as_staff.get(f"/v1/proposals/{proposal.id}")
        assert res.status_code == 403, res.text
        res = await as_staff.post(f"/v1/proposals/{proposal.id}/approve", json={})
        assert res.status_code == 403, res.text


async def test_nothing_runs_while_the_assistant_is_off(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=False))
    assert await prepare() == 0
    assert model.requests == [] and await open_proposals(db) == {}


async def test_nothing_runs_without_a_provider_or_for_a_lapsed_plan(
    db: AsyncSession,
    prepare: Prepare,
    model: Drafting,
    monkeypatch: pytest.MonkeyPatch,
    spend: MemorySpendStore,
    locks: FakeLocks,
) -> None:
    assert await run_playbooks(db, None, spend, locks, clock.now()) == 0
    monkeypatch.setattr(get_settings(), "assistant_pilot_businesses", "bz_elsewhere")
    assert await prepare() == 0
    monkeypatch.setattr(get_settings(), "assistant_pilot_businesses", "")
    await db.execute(update(Business).where(Business.id == BIZ).values(plan_status="lapsed"))
    assert await prepare() == 0
    assert model.requests == [] and await open_proposals(db) == {}


async def test_the_spend_limit_stops_every_call_and_every_proposal(
    db: AsyncSession, prepare: Prepare, model: Drafting, spend: MemorySpendStore
) -> None:
    business = await db.get(Business, BIZ)
    assert business is not None
    spend.micros[(BIZ, spend_month(clock.now(), ZONE))] = spend_limit_cents(business.plan) * 10_000
    assert await prepare() == 0
    assert model.requests == [] and await open_proposals(db) == {}


async def test_reaching_the_limit_mid_run_stops_and_leaves_the_rest_for_later(
    db: AsyncSession,
    prepare: Prepare,
    model: Drafting,
    spend: MemorySpendStore,
    locks: FakeLocks,
) -> None:
    business = await db.get(Business, BIZ)
    assert business is not None
    limit = spend_limit_cents(business.plan) * 10_000

    def costly(request: Generation) -> str:
        spend.micros[(BIZ, spend_month(clock.now(), ZONE))] = limit
        return f"Thanks for your message. {facts_of(request)[0]}"

    model.drafts = [costly]
    made = await prepare()
    proposals = await open_proposals(db)
    assert made == len(proposals) == 3  # the follow-ups, then the dispute's evidence
    assert len(model.requests) == 1
    assert len(locks.held) == 1
    spend.micros.clear()
    await prepare()
    assert set(await open_proposals(db)) == SEED_WORK


async def test_a_model_outage_leaves_the_job_running_and_the_work_for_the_next_run(
    db: AsyncSession, prepare: Prepare, model: Drafting, locks: FakeLocks
) -> None:
    model.failing = True
    assert await prepare() == 2  # the follow-ups need no model
    assert set(await open_proposals(db)) == SEED_FOLLOW_UPS
    assert locks.held == {}
    assert len(model.requests) == 1
    model.failing = False
    await prepare()
    assert set(await open_proposals(db)) == SEED_WORK


async def test_each_run_drafts_for_a_bounded_number_of_subjects(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    model.decision = "skip"
    for _ in range(MOST_DRAFTS + 2):
        await inbound(db, await new_client(db), "Any openings?")
    await prepare()
    assert len(model.requests) == MOST_DRAFTS


async def test_each_business_gets_only_its_own_facts(
    db: AsyncSession, prepare: Prepare, model: Drafting, factory: Factory
) -> None:
    other = await factory.business(name="Other Studio")
    await db.execute(update(Business).where(Business.id == other.id).values(assistant_enabled=True))
    client = Client(
        id=new_id("client"),
        business_id=other.id,
        name="Quentin Other",
        phone=unique_phone(),
        tags=[],
        custom_fields={},
    )
    db.add(client)
    await db.flush()
    theirs = await inbound(db, client.id, "Do you groom cats?", business_id=other.id)
    await prepare()
    assert set(await open_proposals(db, other.id)) == {theirs}
    for request in model.requests:
        text = text_of(request)
        mine = "Birchbark" in text
        assert mine != ("Other Studio" in text)
        assert mine != ("Quentin Other" in text)


async def test_one_business_failing_leaves_the_rest_of_the_run_going(
    db: AsyncSession, prepare: Prepare, model: Drafting, factory: Factory
) -> None:
    other = await factory.business(name="Other Studio")
    await db.execute(update(Business).where(Business.id == other.id).values(assistant_enabled=True))
    client = Client(
        id=new_id("client"),
        business_id=other.id,
        name="Quentin Other",
        phone=unique_phone(),
        tags=[],
        custom_fields={},
    )
    db.add(client)
    await db.flush()
    theirs = await inbound(db, client.id, "Do you groom cats?", business_id=other.id)
    first, last = sorted([(BIZ, "Birchbark"), (other.id, "Other Studio")])
    model.broken = first[1]
    await prepare()
    assert await open_proposals(db, first[0]) == {}
    expected = {theirs} if last[0] == other.id else SEED_WORK
    assert set(await open_proposals(db, last[0])) == expected


async def test_the_worker_runs_playbooks_every_15_minutes_and_on_demand() -> None:
    (job,) = [
        job
        for job in WorkerSettings.cron_jobs
        if isinstance(job, CronJob) and job.name == "cron:prepare_playbooks"
    ]
    assert job.minute == {3, 18, 33, 48}
    names = {getattr(function, "name", None) for function in WorkerSettings.functions}
    assert PLAYBOOKS_JOB in names


async def test_the_owner_turns_the_assistant_on_and_a_run_starts(
    db: AsyncSession, as_owner: httpx.AsyncClient, jobs: FakeJobs
) -> None:
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=False))
    res = ok(await as_owner.patch("/v1/business", json={"assistant_enabled": True}))
    assert res.json()["assistant_enabled"] is True
    assert jobs.calls == [(PLAYBOOKS_JOB, f"playbooks:{BIZ}", (BIZ, None))]
    audit = await db.scalar(
        select(Audit).where(Audit.business_id == BIZ, Audit.action == "business.assistant_enabled")
    )
    assert audit is not None and audit.changes == {"old": False, "new": True}
    ok(await as_owner.patch("/v1/business", json={"name": "Birchbark Grooming"}))
    business = await db.get(Business, BIZ, populate_existing=True)
    assert business is not None and business.assistant_enabled
    ok(await as_owner.patch("/v1/business", json={"assistant_enabled": False}))
    assert jobs.enqueued.count(PLAYBOOKS_JOB) == 1


async def test_only_the_owner_turns_the_assistant_on_or_off(
    api: httpx.AsyncClient,
    db: AsyncSession,
    factory: Factory,
    identities: FakeIdentityProvider,
) -> None:
    business = await db.get(Business, BIZ)
    assert business is not None
    user = await factory.user()
    await factory.staff(business=business, user=user, role="admin")
    api.headers.update({"X-Session-Token": await session_token(identities, db, user.id)})
    res = await api.patch("/v1/business", json={"assistant_enabled": False})
    assert res.status_code == 403, res.text
    api.headers.update({"X-Session-Token": await session_token(identities, db, STAFF_USER)})
    res = await api.patch("/v1/business", json={"assistant_enabled": False})
    assert res.status_code == 403, res.text
    assert business.assistant_enabled


async def test_turning_it_on_is_refused_where_it_is_not_offered(
    as_owner: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, jobs: FakeJobs
) -> None:
    monkeypatch.setattr(get_settings(), "assistant_provider", "")
    res = await as_owner.patch("/v1/business", json={"assistant_enabled": True})
    assert res.status_code == 403 and res.json()["error"] == "assistant_off"
    assert PLAYBOOKS_JOB not in jobs.enqueued


async def test_a_client_text_starts_a_run(
    db: AsyncSession, api: httpx.AsyncClient, jobs: FakeJobs
) -> None:
    phone = unique_phone()
    client_id = await new_client(db, phone=phone)
    ok(await text_in(api, {"From": phone, "Body": "Can I move my visit?", "MessageSid": "SM_pb_1"}))
    thread = await db.scalar(select(Thread.id).where(Thread.client_id == client_id))
    assert thread is not None
    ok(await text_in(api, {"From": phone, "Body": "Or Thursday?", "MessageSid": "SM_pb_4"}))
    texts = (
        await db.scalars(
            select(Message.id).where(Message.thread_id == thread).order_by(Message.created_at)
        )
    ).all()
    # the second text gets a job of its own, so a run already drafting the first can't absorb it
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == [
        (PLAYBOOKS_JOB, f"playbooks:{BIZ}:{thread}:{text}", (BIZ, thread)) for text in texts
    ]
    jobs.calls.clear()
    ok(
        await text_in(
            api, {"From": unique_phone(), "Body": "Who is this?", "MessageSid": "SM_pb_2"}
        )
    )
    await db.execute(update(Business).where(Business.id == BIZ).values(assistant_enabled=False))
    ok(await text_in(api, {"From": phone, "Body": "Hello again", "MessageSid": "SM_pb_3"}))
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == []


async def test_a_dispute_event_starts_a_run_for_its_payment(
    db: AsyncSession, api: httpx.AsyncClient, jobs: FakeJobs
) -> None:
    payment = await db.get(Payment, SEED_DISPUTE)
    assert payment is not None and payment.provider_ref is not None

    def dispute(event_id: str, intent: str) -> str:
        found: dict[str, object] = {
            "id": f"du_{event_id}",
            "payment_intent": intent,
            "amount": 1000,
            "status": "needs_response",
        }
        return json.dumps(
            {"id": event_id, "type": "charge.dispute.updated", "data": {"object": found}}
        )

    ok(
        await api.post(
            "/webhooks/stripe", content=dispute("evt_pb_1", payment.provider_ref), headers=STRIPE
        )
    )
    started = (
        PLAYBOOKS_JOB,
        f"playbooks:{BIZ}:{payment.id}:evt_pb_1",
        (BIZ, payment.id),
    )
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == [started]
    jobs.calls.clear()
    ok(
        await api.post(
            "/webhooks/stripe", content=dispute("evt_pb_2", "pi_unknown"), headers=STRIPE
        )
    )
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == []


async def test_dispute_evidence_draws_on_the_invoice_and_the_visit(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    booking = await db.scalar(
        select(Booking).where(Booking.business_id == BIZ, Booking.invoice_id == "inv_1001")
    )
    assert booking is not None and booking.completed_at is not None
    payment = Payment(
        id=new_id("payment"),
        business_id=BIZ,
        client_id=booking.client_id,
        invoice_id="inv_1001",
        booking_id=booking.id,
        amount_cents=4200,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref=f"pi_{new_id('payment')[4:16]}",
        status="succeeded",
        paid_at=clock.now() - timedelta(days=20),
        dispute_status="needs_response",
        dispute_reason="fraudulent",
        dispute_respond_by=clock.now() + timedelta(days=5),
    )
    db.add(payment)
    await db.flush()
    assert await prepare(subject_id=payment.id) == 1
    facts = facts_of(model.requests[-1])
    labels = {fact.partition(":")[0] for fact in facts}
    assert {
        "payment",
        "dispute reason",
        "invoice 1001",
        "invoice line",
        "visit",
        "completed",
    } <= labels
    (step,) = (await open_proposals(db))[payment.id].steps
    assert step["route"] == f"POST /v1/payments/{payment.id}/dispute-evidence"


async def test_dispute_evidence_finds_the_invoiced_visit_the_signed_agreement_and_the_texts(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    booking = await db.scalar(
        select(Booking).where(Booking.business_id == BIZ, Booking.invoice_id == "inv_1001")
    )
    assert booking is not None and booking.client_id is not None
    contract = Contract(id=new_id("contract"), business_id=BIZ, name="Grooming terms", body="-")
    db.add(contract)
    await db.flush()
    db.add(
        Signature(
            id=new_id("signature"),
            business_id=BIZ,
            contract_id=contract.id,
            client_id=booking.client_id,
            status="signed",
            signed_at=clock.now() - timedelta(days=30),
        )
    )
    await inbound(db, booking.client_id, "Thanks, the coat looks great!")
    payment = Payment(
        id=new_id("payment"),
        business_id=BIZ,
        client_id=booking.client_id,
        invoice_id="inv_1001",
        amount_cents=4200,
        currency="CAD",
        method="card",
        provider="stripe",
        provider_ref=f"pi_{new_id('payment')[4:16]}",
        status="succeeded",
        paid_at=clock.now() - timedelta(days=20),
        dispute_status="needs_response",
        dispute_reason="product_not_received",
        dispute_respond_by=clock.now() + timedelta(days=5),
    )
    db.add(payment)
    await db.flush()
    assert await prepare(subject_id=payment.id) == 1
    request = model.requests[-1]
    labels = {fact.partition(":")[0] for fact in facts_of(request)}
    assert {"visit", "signed agreement"} <= labels
    assert any(fact.startswith("signed agreement: Grooming terms, ") for fact in facts_of(request))
    assert "client: Thanks, the coat looks great!" in text_of(request).split("\n\n", 1)[1]


@pytest.mark.parametrize(
    "decided",
    ['{"decision": "maybe", "question": ""}', "not json", '{"decision": "ask", "question": " "}'],
)
async def test_a_decision_the_model_garbles_twice_makes_nothing(
    db: AsyncSession, prepare: Prepare, model: Drafting, decided: str
) -> None:
    model.decided = [decided, decided]
    assert await prepare(subject_id="th_sophie") == 0
    assert "th_sophie" not in await open_proposals(db)


async def test_a_decision_the_model_garbles_once_is_asked_again(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    model.decided = [""]
    assert await prepare(subject_id="th_sophie") == 1
    assert len(model.requests) == 3


async def test_a_run_can_be_limited_to_one_business(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    assert await prepare(business_id="bz_elsewhere") == 0
    assert model.requests == []
    assert await prepare(business_id=BIZ, subject_id=SEED_FOLLOW_UP) == 1


@pytest.fixture
def stand_in(tmp_path: Path) -> Iterator[ModelStandIn]:
    with model_stand_in(tmp_path / "model", {}) as running:
        yield running


def _gemini(stand_in: ModelStandIn) -> GeminiModel:
    return GeminiModel(
        project=PROJECT,
        location=get_settings().assistant_location,
        models=get_settings().assistant_models,
        api_base=stand_in.url,
    )


async def test_the_e2e_stand_in_drafts_a_reply_the_facts_check_accepts(
    db: AsyncSession, stand_in: ModelStandIn, spend: MemorySpendStore, locks: FakeLocks
) -> None:
    model = _gemini(stand_in)
    assert await run_playbooks(db, model, spend, locks, clock.now(), subject_id="th_sophie") == 1
    (step,) = (await open_proposals(db))["th_sophie"].steps
    assert isinstance(step["body"], dict)
    assert "client: Sophie" in str(step["body"]["body"])


async def test_the_e2e_stand_in_s_made_up_amount_is_caught_and_drafted_again(
    db: AsyncSession,
    stand_in: ModelStandIn,
    spend: MemorySpendStore,
    locks: FakeLocks,
) -> None:
    token = f"pb{uuid4().hex[:12]}"
    client = await new_client(db)
    thread = await inbound(db, client, f"Is my invoice ready? {token}")
    # the decision takes the first call, the first draft the second
    fail_next(stand_in.faults, token, "amount", count=2)
    model = _gemini(stand_in)
    assert await run_playbooks(db, model, spend, locks, clock.now(), subject_id=thread) == 1
    (step,) = (await open_proposals(db))[thread].steps
    assert isinstance(step["body"], dict)
    assert INVENTED_AMOUNT.removeprefix("$") not in str(step["body"]["body"])


async def test_an_unreadable_spend_skips_the_business_without_failing_the_job(
    db: AsyncSession, model: Drafting, locks: FakeLocks
) -> None:
    class Unreadable(MemorySpendStore):
        async def spent(self, business_id: str, month: str) -> int:
            raise ModelUnavailable("assistant spend is temporarily unavailable")

    assert await run_playbooks(db, model, Unreadable(), locks, clock.now()) == 0
    assert model.requests == []


async def test_a_text_that_arrives_while_a_reply_is_drafted_outdates_the_draft(
    db: AsyncSession, as_owner: httpx.AsyncClient, prepare: Prepare, model: Drafting
) -> None:
    async def wednesday() -> None:
        await inbound(db, "cl_sophie", "Actually, could we do Wednesday?")

    model.during = wednesday
    assert await prepare(subject_id="th_sophie") == 1
    first = (await open_proposals(db))["th_sophie"]
    assert (await as_owner.get(f"/v1/proposals/{first.id}")).json()["stale"] is True
    assert await prepare(subject_id="th_sophie") == 1
    second = (await open_proposals(db))["th_sophie"]
    assert second.id != first.id
    assert "Wednesday" in text_of(model.requests[-1])


@pytest.mark.parametrize("reachable", ["no phone", "stopped"])
async def test_no_reply_is_drafted_for_a_client_who_cant_be_texted(
    db: AsyncSession, prepare: Prepare, model: Drafting, reachable: str
) -> None:
    client = await new_client(db, phone=None if reachable == "no phone" else "")
    if reachable == "stopped":
        await replied_stop(db, client)
    thread = await inbound(db, client, "Can I move my visit?")
    assert await prepare(subject_id=thread) == 0
    assert model.requests == []


async def test_a_failed_reply_makes_way_for_a_new_draft_when_the_client_writes_again(
    db: AsyncSession, prepare: Prepare
) -> None:
    await prepare(subject_id="th_sophie")
    first = (await open_proposals(db))["th_sophie"]
    failed = [{**first.steps[0], "result": {"status": 503, "error": "sms_unavailable"}}]
    await db.execute(update(Proposal).where(Proposal.id == first.id).values(steps=failed))
    await inbound(db, "cl_sophie", "I can't do Tuesday", at=first.created_at + timedelta(minutes=1))
    assert await prepare(subject_id="th_sophie") == 1
    assert await db.get(Proposal, first.id, populate_existing=True) is None


async def test_an_expired_follow_up_makes_way_for_the_next(
    db: AsyncSession, prepare: Prepare
) -> None:
    await db.execute(
        update(Invoice)
        .where(Invoice.id == SEED_FOLLOW_UP)
        .values(updated_at=clock.now() - timedelta(days=20))
    )
    old = Proposal(
        id=new_id("proposal"),
        business_id=BIZ,
        subject_type="invoice",
        subject_id=SEED_FOLLOW_UP,
        status="open",
        steps=[{"route": f"POST /v1/invoices/{SEED_FOLLOW_UP}/remind", "body": {}}],
        created_at=clock.now() - timedelta(days=7, minutes=1),
    )
    db.add(old)
    await db.flush()
    assert await prepare(subject_id=SEED_FOLLOW_UP) == 1
    assert await db.get(Proposal, old.id, populate_existing=True) is None


async def test_a_partial_payment_expires_the_follow_up_and_the_next_run_prepares_another(
    db: AsyncSession, prepare: Prepare, as_owner: httpx.AsyncClient, locks: FakeLocks
) -> None:
    await prepare(subject_id=SEED_FOLLOW_UP)
    first = (await open_proposals(db))[SEED_FOLLOW_UP]
    invoice = await db.get(Invoice, SEED_FOLLOW_UP)
    assert invoice is not None
    owed = await ledger.invoice_balance(db, invoice)
    paid = await as_owner.post(
        f"/v1/invoices/{SEED_FOLLOW_UP}/payments",
        json={"amount_cents": 500, "method": "cash"},
        headers=key(),
    )
    assert paid.status_code == 201, paid.text
    assert SEED_FOLLOW_UP not in await open_proposals(db)
    locks.held.clear()
    assert await prepare(subject_id=SEED_FOLLOW_UP) == 1
    assert (await open_proposals(db))[SEED_FOLLOW_UP].id != first.id
    # the card reads the amount left from the invoice, which now counts the payment
    assert await ledger.invoice_balance(db, invoice) == owed - 500


async def test_each_run_counts_subjects_and_drafts_dispute_evidence_first(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    for _ in range(MOST_DRAFTS + 2):
        await inbound(db, await new_client(db), "Any openings?")
    await prepare()
    proposals = await open_proposals(db)
    assert SEED_DISPUTE in proposals
    replies = [p for p in proposals.values() if p.subject_type == "thread"]
    assert len(replies) == MOST_DRAFTS - 1


async def test_a_model_outage_ends_the_run_for_every_business(
    db: AsyncSession, prepare: Prepare, model: Drafting, factory: Factory
) -> None:
    other = await factory.business(name="Other Studio")
    await db.execute(update(Business).where(Business.id == other.id).values(assistant_enabled=True))
    db.add(
        Client(
            id=(client := new_id("client")),
            business_id=other.id,
            name="Quentin Other",
            phone=unique_phone(),
            tags=[],
            custom_fields={},
        )
    )
    await db.flush()
    await inbound(db, client, "Do you groom cats?", business_id=other.id)
    model.failing = True
    await prepare()
    assert len(model.requests) == 1


async def test_a_model_call_that_hangs_is_cut_off_and_counted(
    db: AsyncSession,
    prepare: Prepare,
    model: Drafting,
    spend: MemorySpendStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(playbooks, "CALL_SECONDS", 0.05)
    model.hanging = True
    assert await asyncio.wait_for(prepare(), 5) == 2  # the follow-ups need no model
    assert len(model.requests) == 1
    # a cut-off call reports no usage, though the model read what it was sent
    assert spend.micros[(BIZ, spend_month(clock.now(), ZONE))] > 0


async def test_a_run_stops_at_its_deadline(
    db: AsyncSession, prepare: Prepare, model: Drafting, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(playbooks, "RUN_SECONDS", 0.0)
    assert await prepare() == 0
    assert model.requests == []


async def test_each_run_starts_one_business_further_along(
    db: AsyncSession, prepare: Prepare, model: Drafting, factory: Factory, locks: FakeLocks
) -> None:
    other = await factory.business(name="Other Studio")
    await db.execute(update(Business).where(Business.id == other.id).values(assistant_enabled=True))
    db.add(
        Client(
            id=(client := new_id("client")),
            business_id=other.id,
            name="Quentin Other",
            phone=unique_phone(),
            tags=[],
            custom_fields={},
        )
    )
    await db.flush()
    await inbound(db, client, "Do you groom cats?", business_id=other.id)
    model.decision = "skip"
    firsts: list[bool] = []
    for _ in range(2):
        await prepare()
        firsts.append("Other Studio" in text_of(model.requests[0]))
        model.requests.clear()
        locks.held.clear()
        clock.travel(clock.now() + timedelta(minutes=15))
    assert firsts[0] != firsts[1]


async def test_a_manage_page_message_starts_a_run_for_its_thread(
    db: AsyncSession, api: httpx.AsyncClient, jobs: FakeJobs
) -> None:
    booking = await db.scalar(
        select(Booking).where(
            Booking.business_id == BIZ,
            Booking.manage_token.is_not(None),
            Booking.starts_at > clock.now(),
            Booking.status == "confirmed",
        )
    )
    assert booking is not None and booking.client_id is not None
    sent = await api.post(
        f"/manage/{booking.manage_token}/message", json={"body": "Running late"}, headers=key()
    )
    assert sent.status_code == 200, sent.text
    thread = await db.scalar(select(Thread.id).where(Thread.client_id == booking.client_id))
    started = (PLAYBOOKS_JOB, f"playbooks:{BIZ}:{thread}:{sent.json()['id']}", (BIZ, thread))
    assert [call for call in jobs.calls if call[0] == PLAYBOOKS_JOB] == [started]


def stored_by_another_run(
    db: AsyncSession, thread: str, at: datetime
) -> Callable[[], Awaitable[None]]:
    async def store() -> None:
        db.add(
            Proposal(
                id=new_id("proposal"),
                business_id=BIZ,
                subject_type="thread",
                subject_id=thread,
                status="open",
                steps=[{"route": "POST /v1/messages", "body": {"client_id": "x", "body": "Other"}}],
                created_at=at,
            )
        )
        await db.flush()

    return store


async def test_a_draft_another_run_stored_from_an_older_text_gives_way(
    db: AsyncSession, prepare: Prepare, model: Drafting, locks: FakeLocks
) -> None:
    client = await new_client(db)
    thread = await inbound(db, client, "Can I come Tuesday?", at=clock.now() - timedelta(hours=1))
    await inbound(db, client, "Or Wednesday?")
    model.during = stored_by_another_run(db, thread, clock.now() - timedelta(hours=1))
    assert await prepare(subject_id=thread) == 1
    (step,) = (await open_proposals(db))[thread].steps
    assert isinstance(step["body"], dict) and step["body"]["body"] != "Other"
    assert len(locks.held) == 1


async def test_a_draft_another_run_stored_from_a_newer_text_stands_and_frees_the_claim(
    db: AsyncSession, prepare: Prepare, model: Drafting, locks: FakeLocks
) -> None:
    client = await new_client(db)
    thread = await inbound(db, client, "Can I come Tuesday?")
    model.during = stored_by_another_run(db, thread, clock.now() + timedelta(minutes=1))
    assert await prepare(subject_id=thread) == 0
    (step,) = (await open_proposals(db))[thread].steps
    assert isinstance(step["body"], dict) and step["body"]["body"] == "Other"
    assert locks.held == {}


async def test_a_broadcast_neither_answers_a_client_nor_outdates_their_reply(
    db: AsyncSession, as_owner: httpx.AsyncClient, prepare: Prepare
) -> None:
    broadcast = Broadcast(
        id=new_id("broadcast"), business_id=BIZ, name="Holiday hours", status="sent"
    )
    db.add(broadcast)
    await db.flush()

    async def holiday_hours(thread: str, at: datetime) -> None:
        db.add(
            Message(
                id=new_id("message"),
                business_id=BIZ,
                thread_id=thread,
                direction="out",
                body="We close at noon on Friday.",
                status="sent",
                broadcast_id=broadcast.id,
                created_at=at,
            )
        )
        await db.flush()

    await prepare(subject_id="th_sophie")
    draft = (await open_proposals(db))["th_sophie"]
    await holiday_hours("th_sophie", draft.created_at + timedelta(minutes=5))
    assert (await as_owner.get(f"/v1/proposals/{draft.id}")).json()["stale"] is False
    assert await prepare(subject_id="th_sophie") == 0
    assert (await open_proposals(db))["th_sophie"].id == draft.id

    client = await new_client(db)
    thread = await inbound(db, client, "Can I move Tuesday?", at=clock.now() - timedelta(hours=1))
    await holiday_hours(thread, clock.now())
    assert await prepare(subject_id=thread) == 1


async def test_a_class_message_neither_answers_a_client_nor_outdates_their_reply(
    db: AsyncSession, as_owner: httpx.AsyncClient, prepare: Prepare
) -> None:
    slot = await db.scalar(select(Slot.id).where(Slot.business_id == BIZ).limit(1))
    assert slot is not None

    async def bring_a_mat(thread: str, at: datetime) -> None:
        db.add(
            Message(
                id=new_id("message"),
                business_id=BIZ,
                thread_id=thread,
                direction="out",
                body="Bring a mat tonight.",
                status="sent",
                slot_id=slot,
                created_at=at,
            )
        )
        await db.flush()

    await prepare(subject_id="th_sophie")
    draft = (await open_proposals(db))["th_sophie"]
    await bring_a_mat("th_sophie", draft.created_at + timedelta(minutes=5))
    assert (await as_owner.get(f"/v1/proposals/{draft.id}")).json()["stale"] is False
    assert await prepare(subject_id="th_sophie") == 0
    assert (await open_proposals(db))["th_sophie"].id == draft.id

    client = await new_client(db)
    thread = await inbound(db, client, "Can I move Tuesday?", at=clock.now() - timedelta(hours=1))
    await bring_a_mat(thread, clock.now())
    assert await prepare(subject_id=thread) == 1


async def test_after_a_start_the_reply_answers_what_the_client_asked_before(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    client = await new_client(db)
    asked = "What time do you close today?"
    thread = await inbound(db, client, asked, at=clock.now() - timedelta(minutes=10))
    await inbound(db, client, "STOP", at=clock.now() - timedelta(minutes=5))
    restarted = clock.now()
    await inbound(db, client, "START", at=restarted)
    assert await prepare(subject_id=thread) == 1
    conversation = text_of(model.requests[0]).splitlines()
    assert conversation[-1] == f"client: {asked}"
    assert "client: START" not in conversation and "client: STOP" not in conversation
    assert (await open_proposals(db))[thread].created_at == restarted


async def test_a_start_with_nothing_else_to_answer_asks_the_model_nothing(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    thread = await inbound(db, await new_client(db), "START")
    assert await prepare(subject_id=thread) == 0
    assert model.requests == []


async def test_a_question_leaves_room_in_the_memory_for_its_answer(
    db: AsyncSession, prepare: Prepare, model: Drafting
) -> None:
    model.decision, model.question = "ask", "Is there parking? " * 20
    assert await prepare(subject_id="th_sophie") == 1
    (step,) = (await open_proposals(db))["th_sophie"].steps
    question = str(step["question"])
    assert len(question) <= QUESTION_CHARS
    assert question == "Is there parking? " * 6 + "Is there…"
    assert shortened("Is there parking?", 12) == "Is there…"
    assert shortened("Supercalifragilistic", 8) == "Superca…"
    assert shortened("Short?", 12) == "Short?"
    assert shortened("Is it free? Thanks", 13) == "Is it free?…"
