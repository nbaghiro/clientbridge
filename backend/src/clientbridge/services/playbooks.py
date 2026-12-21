"""Playbooks: jobs that find work for owners and admins and prepare it as proposals."""

import hashlib
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable, Sequence
from datetime import datetime, timedelta
from functools import cache, partial
from pathlib import Path
from typing import Literal

from babel import dates
from pydantic import BaseModel, ValidationError
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.ids import new_id
from clientbridge.core.locale import (
    SOURCE_LOCALE,
    format_day_and_time,
    format_money,
    locale_for,
)
from clientbridge.core.scoping import scoped, scoped_delete
from clientbridge.integrations.jobs import Jobs
from clientbridge.integrations.llm import (
    Generated,
    Generation,
    JsonObject,
    LanguageModel,
    ModelUnavailable,
    SpendLimitReached,
    SpendStore,
    Text,
    Turn,
    assert_spend_left,
    assistant_offered,
    generate_counted,
    without_links,
)
from clientbridge.integrations.locks import Locks
from clientbridge.models.assistant import Proposal, ProposalSubject
from clientbridge.models.billing import Invoice, Line
from clientbridge.models.business import Business
from clientbridge.models.catalog import Item
from clientbridge.models.clients import Client, Note
from clientbridge.models.documents import Contract, Signature
from clientbridge.models.messaging import Message, Thread
from clientbridge.models.payments import Payment
from clientbridge.models.platform import Audit
from clientbridge.models.scheduling import Booking, Slot
from clientbridge.schemas.proposals import ProposalStep
from clientbridge.services import ledger
from clientbridge.services.consents import stopped_clients
from clientbridge.services.messaging import client_number, is_reply_keyword
from clientbridge.services.plans import serving
from clientbridge.services.proposals import (
    LIFETIMES,
    lifetime_ended,
    log_outcome,
    source_of,
    started,
    steps_of,
)

PLAYBOOKS_JOB = "run_playbooks"
PROMPTS = Path(__file__).resolve().parents[1] / "prompts"
FOLLOW_UP_GAP = timedelta(days=7)
# model-backed subjects each business gets per run, so one busy inbox can't hold up the rest
MOST_DRAFTS = 10
# under the worker's 900-second job timeout, so a slow run ends before the job is cancelled
RUN_SECONDS = 600.0
CALL_SECONDS = 60.0
# the cron's interval: each run starts one business further along the order
_ROTATION_SECONDS = 15 * 60
HISTORY = 12
UPCOMING = 3
# a question leaves most of a 300-character memory for the owner's answer kept with it
QUESTION_CHARS = 120
REPLY_CHARS = 1000
EVIDENCE_CHARS = 20000
_LONGEST_CLAIM = timedelta(days=30)
_FIGURE = re.compile(r"\d+(?:[.,:]\d+)*")
_WORD = re.compile(r"[^\W\d_]+")
_OUTPUT_TOKENS = 1024
DECISION_SCHEMA: JsonObject = {
    "type": "object",
    "properties": {
        "decision": {
            "type": "string",
            "enum": ["reply", "ask", "skip"],
            "description": "reply to draft an answer, ask when a fact is missing, skip otherwise",
        },
        "question": {
            "type": "string",
            "description": (
                f"for ask, one question for the owner of at most {QUESTION_CHARS} characters;"
                " otherwise empty"
            ),
        },
    },
    "required": ["decision", "question"],
}

_log = logging.getLogger(__name__)


class Decision(BaseModel):
    decision: Literal["reply", "ask", "skip"]
    question: str = ""


class _ModelFailed(Exception):
    pass


def shortened(text: str, limit: int) -> str:
    """The text within the limit, cut after a whole word and marked with an ellipsis."""
    if len(text) <= limit:
        return text
    cut = text[: limit - 1]
    # the word the limit falls in is left out whole
    if not (text[limit - 1].isspace() or cut[-1].isspace()) and len(cut.split()) > 1:
        cut = cut.rsplit(None, 1)[0]
    return cut.rstrip(" ,;:.-") + "…"


@cache
def prompt(name: str) -> str:
    return (PROMPTS / f"{name}.md").read_text()


def _calendar() -> tuple[frozenset[str], dict[str, int]]:
    """English weekday names, and month names with their number, lowercased."""
    days = frozenset(
        name.lower()
        for width in ("wide", "abbreviated")
        for name in dates.get_day_names(width, locale=SOURCE_LOCALE).values()
    )
    months = {
        name.lower(): number
        for width in ("wide", "abbreviated")
        for number, name in dates.get_month_names(width, locale=SOURCE_LOCALE).items()
    }
    return days, months


_DAYS, _MONTHS = _calendar()


def _figures(text: str) -> set[str]:
    """Each number, plus the hour of a time and the dollars of a whole amount."""
    found = set(_FIGURE.findall(text))
    for figure in list(found):
        hour, colon, _ = figure.partition(":")
        if colon:
            found.add(hour)
        whole, point, cents = figure.rpartition(".")
        if point and cents == "00":
            found.add(whole)
    return found


def _dated(text: str) -> list[tuple[int, str, str]]:
    """Each month name followed by a day number, as (month, day, the words written)."""
    found: list[tuple[int, str, str]] = []
    for word in _WORD.finditer(text):
        month = _MONTHS.get(word[0].lower())
        day = _FIGURE.match(text[word.end() :].lstrip(" ."))
        # "May" alone is a verb; a month counts once a day number follows it
        if month is not None and day is not None:
            found.append((month, day[0], f"{word[0]} {day[0]}"))
    return found


def unsupported(draft: str, facts: Sequence[str]) -> list[str]:
    """Each figure, weekday or date in the draft that no fact contains."""
    joined = " ".join(facts)
    figures = _figures(joined)
    days = {word.lower() for word in _WORD.findall(joined)} & _DAYS
    dated = {(month, day) for month, day, _ in _dated(joined)}
    found = [figure for figure in _FIGURE.findall(draft) if figure not in figures]
    found += [word for word in _WORD.findall(draft) if word.lower() in _DAYS - days]
    found += [words for month, day, words in _dated(draft) if (month, day) not in dated]
    return found


def _facts_block(facts: Sequence[str]) -> str:
    # the e2e model stand-in reads these "- " lines under "facts:" up to the blank line
    return "\n".join(["facts:", *(f"- {fact}" for fact in facts), ""])


def _claim_key(subject_id: str, *versions: str) -> str:
    digest = hashlib.sha256("|".join(versions).encode()).hexdigest()[:16]
    return f"playbook:{subject_id}:{digest}"


async def run_playbooks(
    db: AsyncSession,
    model: LanguageModel | None,
    spend: SpendStore,
    locks: Locks,
    now: datetime,
    *,
    business_id: str | None = None,
    subject_id: str | None = None,
) -> int:
    """Prepare replies, follow-ups and dispute evidence for each business that has it on."""
    if model is None:
        return 0
    stmt = select(Business.id).where(Business.assistant_enabled.is_(True), serving(now))
    if business_id is not None:
        stmt = stmt.where(Business.id == business_id)
    ids = list((await db.scalars(stmt.order_by(Business.id))).all())
    if ids:
        first = int(now.timestamp()) // _ROTATION_SECONDS % len(ids)
        ids = ids[first:] + ids[:first]
    deadline = time.monotonic() + RUN_SECONDS
    made = 0
    for biz in ids:
        if time.monotonic() >= deadline:
            _log.warning("playbooks ran out of time", extra={"business": biz})
            break
        business = await db.get(Business, biz, populate_existing=True)
        if business is None or not assistant_offered(biz):
            continue
        runner = Playbook(db, model, spend, locks, business, now, subject_id, deadline)
        try:
            await runner.run()
        except SpendLimitReached:
            _log.info("playbooks stopped at the spend limit", extra={"business": biz})
        except ModelUnavailable:
            _log.warning("playbooks could not read the spend", extra={"business": biz})
        except Exception:
            # one business's failure must not stop the run for every business after it
            _log.exception("playbooks failed for a business", extra={"business": biz})
            await db.rollback()
        made += runner.made
        if runner.down:
            # the model is likely down for everyone, so the rest wait for the next run
            break
    return made


async def start_playbooks(
    db: AsyncSession,
    jobs: Jobs,
    business_id: str,
    subject_id: str | None = None,
    version: str | None = None,
) -> None:
    """Queue a run for one business, or one version of a subject, when it has the assistant on."""
    business = await db.get(Business, business_id)
    if business is None or not business.assistant_enabled or not assistant_offered(business_id):
        return
    # a job per subject version, so a text that arrives mid-run isn't absorbed by that run
    job_id = ":".join(
        part for part in ("playbooks", business_id, subject_id, version) if part is not None
    )
    await jobs.enqueue(PLAYBOOKS_JOB, business_id, subject_id, job_id=job_id)


class Playbook:
    """One business's run: code picks the work, the model only writes text and decides replies."""

    def __init__(
        self,
        db: AsyncSession,
        model: LanguageModel,
        spend: SpendStore,
        locks: Locks,
        business: Business,
        now: datetime,
        subject_id: str | None,
        deadline: float,
    ) -> None:
        self.db = db
        self.model = model
        self.spend = spend
        self.locks = locks
        self.business = business
        self.biz = business.id
        self.now = now
        self.only = subject_id
        self.deadline = deadline
        self.locale = locale_for(business=business)
        self.held: dict[tuple[str | None, str | None], list[Proposal]] = {}
        self.drafts = 0
        self.made = 0
        # one failed call likely means an outage, so the run asks the model nothing more
        self.down = False

    async def run(self) -> None:
        await assert_spend_left(self.spend, self.biz, self.business.plan, self.business.timezone)
        memories = await self._memories()
        self.held = await self._held()
        await self.follow_ups()
        # evidence has a bank's deadline, so a busy inbox never holds it up
        await self.disputes(memories)
        await self.replies(memories)

    def _done(self) -> bool:
        return self.drafts >= MOST_DRAFTS or self.down or time.monotonic() >= self.deadline

    async def follow_ups(self) -> None:
        """Overdue invoices whose automatic notice and last reminder are both a week old."""
        reminded = (
            scoped(Audit, self.biz)
            .with_only_columns(Audit.id)
            .where(
                Audit.entity_type == "invoice",
                Audit.entity_id == Invoice.id,
                Audit.action == "invoice.remind",
                Audit.created_at > self.now - FOLLOW_UP_GAP,
            )
            .correlate(Invoice)
            .exists()
        )
        stmt = scoped(Invoice, self.biz).where(
            ledger.invoice_status_expr() == "overdue",
            Invoice.overdue_notified_at <= self.now - FOLLOW_UP_GAP,
            ~reminded,
        )
        if self.only is not None:
            stmt = stmt.where(Invoice.id == self.only)
        for invoice in (await self.db.scalars(stmt.order_by(Invoice.due_at))).all():
            if await self._blocked("invoice", invoice.id, invoice.updated_at):
                continue
            step = ProposalStep(route=f"POST /v1/invoices/{invoice.id}/remind", body={})
            await self._propose("invoice", invoice.id, [step])

    async def replies(self, memories: list[str]) -> None:
        """Unanswered client texts from the last three days, from clients who can be texted back."""
        latest = (
            select(Message.id)
            .where(
                Message.thread_id == Thread.id,
                Message.broadcast_id.is_(None),
                Message.slot_id.is_(None),
            )
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(1)
            .correlate(Thread)
            .scalar_subquery()
        )
        stmt = (
            scoped(Thread, self.biz)
            .add_columns(Client, Message)
            .join(Client, Client.id == Thread.client_id)
            .join(Message, Message.id == latest)
            .where(
                Client.deleted_at.is_(None),
                Message.direction == "in",
                Message.created_at > self.now - LIFETIMES["reply"],
            )
        )
        if self.only is not None:
            stmt = stmt.where(Thread.id == self.only)
        rows = (await self.db.execute(stmt.order_by(Message.created_at.desc()))).tuples().all()
        stopped = await stopped_clients(self.db, self.biz, [client.id for _, client, _ in rows])
        for thread, client, last in rows:
            if self._done():
                break
            if client_number(client) is None or client.id in stopped:
                continue
            if await self._blocked("thread", thread.id, last.created_at):
                continue
            await self._once(
                _claim_key(thread.id, last.id, *memories),
                LIFETIMES["reply"],
                partial(self._reply, thread, client, last, memories),
            )

    async def disputes(self, memories: list[str]) -> None:
        """Open disputes whose evidence is still due, each answered with a drafted summary."""
        stmt = scoped(Payment, self.biz).where(
            Payment.dispute_respond_by > self.now,
            Payment.dispute_status.is_(None) | (Payment.dispute_status == "needs_response"),
        )
        if self.only is not None:
            stmt = stmt.where(Payment.id == self.only)
        for payment in (await self.db.scalars(stmt.order_by(Payment.dispute_respond_by))).all():
            due = payment.dispute_respond_by
            if self._done() or due is None:
                break
            if await self._blocked("payment", payment.id, payment.updated_at):
                continue
            await self._once(
                _claim_key(payment.id, payment.updated_at.isoformat(), *memories),
                min(due - self.now, _LONGEST_CLAIM),
                partial(self._evidence, payment, memories),
            )

    async def _reply(
        self, thread: Thread, client: Client, last: Message, memories: list[str]
    ) -> bool:
        # a STOP or START isn't something to answer, so the reply is to what the client said before
        said = [
            message
            for message in await self._messages(thread.id)
            if not (message.direction == "in" and is_reply_keyword(message.body or ""))
        ]
        if (
            not said
            or said[-1].direction != "in"
            or said[-1].created_at <= self.now - LIFETIMES["reply"]
        ):
            return True
        facts = [*await self._client_facts(client), *memories]
        content = "\n".join([_facts_block(facts), "conversation, oldest first:", *_lines(said)])
        decision = await self._decide(content)
        if decision is None or decision.decision == "skip":
            return True
        if decision.decision == "ask":
            question = shortened(decision.question.strip(), QUESTION_CHARS)
            if not question:
                return True
            step = ProposalStep(
                route="POST /v1/notes",
                body={"parent_type": "business", "parent_id": self.biz, "body": ""},
                question=question,
            )
            return await self._propose("thread", thread.id, [step], based_on=last.created_at)
        draft = await self._checked(prompt("reply"), content, facts, REPLY_CHARS)
        if draft is None:
            return True
        step = ProposalStep(route="POST /v1/messages", body={"client_id": client.id, "body": draft})
        return await self._propose("thread", thread.id, [step], based_on=last.created_at)

    async def _evidence(self, payment: Payment, memories: list[str]) -> bool:
        facts = [*await self._payment_facts(payment), *memories]
        texts = [] if payment.client_id is None else await self._client_texts(payment.client_id)
        content = "\n".join(
            [
                _facts_block(facts),
                *(["texts with the client, oldest first:", *texts] if texts else []),
                "evidence summary for the bank:",
            ]
        )
        summary = await self._checked(prompt("dispute_evidence"), content, facts, EVIDENCE_CHARS)
        if summary is None:
            return True
        step = ProposalStep(
            route=f"POST /v1/payments/{payment.id}/dispute-evidence", body={"body": summary}
        )
        return await self._propose("payment", payment.id, [step], based_on=payment.updated_at)

    async def _decide(self, content: str) -> Decision | None:
        """Whether to reply, from at most two tries at an answer that fits the schema."""
        for attempt in range(2):
            decided = await self._generate(
                prompt("reply_decision"), content, output_schema=DECISION_SCHEMA
            )
            try:
                return Decision.model_validate(json.loads(decided.text))
            except (ValueError, ValidationError):
                _log.warning(
                    "reply decision was not valid", extra={"business": self.biz, "attempt": attempt}
                )
        return None

    async def _checked(
        self, system: str, content: str, facts: Sequence[str], limit: int
    ) -> str | None:
        """A draft whose every figure and date is one of the facts, from at most two tries."""
        for attempt in range(2):
            draft = (await self._generate(system, content)).text.strip()
            wrong = unsupported(draft, facts)
            if draft and not wrong and len(draft) <= limit:
                return draft
            _log.warning(
                "playbook draft failed its facts check",
                extra={"business": self.biz, "attempt": attempt, "unsupported": len(wrong)},
            )
        return None

    async def _generate(
        self, system: str, content: str, *, output_schema: JsonObject | None = None
    ) -> Generated:
        timezone = self.business.timezone
        await assert_spend_left(self.spend, self.biz, self.business.plan, timezone)
        ends = min(self.deadline, time.monotonic() + CALL_SECONDS)
        request = Generation(
            tier="fast",
            system=system,
            turns=(Turn(role="user", parts=(Text(content),)),),
            output_schema=output_schema,
            max_tokens=_OUTPUT_TOKENS,
            thinking="low",
            deadline=ends,
        )
        # no transaction stays open while the model writes
        await self.db.commit()
        try:
            generated = await generate_counted(
                self.model,
                request,
                store=self.spend,
                business_id=self.biz,
                timezone=timezone,
                ends=ends,
            )
        except ModelUnavailable as error:
            _log.warning(
                "playbook model call failed", extra={"business": self.biz, "code": error.code}
            )
            raise _ModelFailed from error
        return generated

    async def _once(
        self, key: str, lifetime: timedelta, prepare: Callable[[], Awaitable[bool]]
    ) -> None:
        """Prepares this version of the subject once; a failed or lost try leaves it for later."""
        token = await self.locks.acquire(key, max(int(lifetime.total_seconds()), 60))
        if token is None:
            return
        self.drafts += 1
        done = False
        try:
            done = await prepare()
        except _ModelFailed:
            self.down = True
        finally:
            if not done:
                await self.locks.release(key, token)

    async def _held(self) -> dict[tuple[str | None, str | None], list[Proposal]]:
        """The business's open and dismissed playbook proposals, read once per run."""
        stmt = scoped(Proposal, self.biz).where(
            Proposal.conversation_id.is_(None),
            Proposal.subject_id.is_not(None),
            Proposal.status.in_(("open", "dismissed")),
        )
        if self.only is not None:
            stmt = stmt.where(Proposal.subject_id == self.only)
        held: dict[tuple[str | None, str | None], list[Proposal]] = {}
        for proposal in (await self.db.scalars(stmt)).all():
            held.setdefault((proposal.subject_type, proposal.subject_id), []).append(proposal)
        return held

    def _holds(self, proposal: Proposal, changed: datetime) -> bool:
        ended = proposal.status == "open" and lifetime_ended(proposal, self.now)
        return started(steps_of(proposal)) or (proposal.created_at >= changed and not ended)

    async def _blocked(
        self, subject_type: ProposalSubject, subject_id: str, changed: datetime
    ) -> bool:
        """An open proposal still current, or a dismissal since the subject last changed."""
        held = self.held.get((subject_type, subject_id), [])
        if any(self._holds(proposal, changed) for proposal in held):
            return True
        if not any(proposal.status == "open" for proposal in held):
            return False
        # an out-of-date card is read again before it goes, as someone may have approved it since
        existing = await self.db.scalars(
            scoped(Proposal, self.biz).where(
                Proposal.conversation_id.is_(None),
                Proposal.subject_type == subject_type,
                Proposal.subject_id == subject_id,
                Proposal.status.in_(("open", "dismissed")),
            )
        )
        blocked = False
        for proposal in existing.all():
            if self._holds(proposal, changed):
                blocked = True
            elif proposal.status == "open":
                await self.db.delete(proposal)
                log_outcome(self.biz, source_of(proposal), proposal.created_at, "expired")
        await self.db.commit()
        return blocked

    async def _propose(
        self,
        subject_type: ProposalSubject,
        subject_id: str,
        steps: list[ProposalStep],
        *,
        based_on: datetime | None = None,
    ) -> bool:
        """Stores the proposal as of the version it was drafted from, so a change since is newer."""
        made = await self._insert(subject_type, subject_id, steps, based_on)
        # another run stored a draft first; an older one gives way, a newer one stands
        if (
            made is None
            and based_on is not None
            and await self._replace_older(subject_type, subject_id, based_on)
        ):
            made = await self._insert(subject_type, subject_id, steps, based_on)
        await self.db.commit()
        self.made += made is not None
        return made is not None

    async def _insert(
        self,
        subject_type: ProposalSubject,
        subject_id: str,
        steps: list[ProposalStep],
        based_on: datetime | None,
    ) -> str | None:
        dated = {} if based_on is None else {"created_at": based_on}
        return await self.db.scalar(
            insert(Proposal)
            .values(
                id=new_id("proposal"),
                business_id=self.biz,
                subject_type=subject_type,
                subject_id=subject_id,
                status="open",
                steps=[step.model_dump() for step in steps],
                **dated,
            )
            .on_conflict_do_nothing(
                index_elements=["business_id", "subject_type", "subject_id"],
                index_where=text(
                    "status = 'open' AND conversation_id IS NULL AND subject_id IS NOT NULL"
                ),
            )
            .returning(Proposal.id)
        )

    async def _replace_older(
        self, subject_type: ProposalSubject, subject_id: str, based_on: datetime
    ) -> bool:
        """Deletes the subject's open draft when it is older than this one and nothing has run."""
        current = await self.db.scalar(
            scoped(Proposal, self.biz)
            .where(
                Proposal.conversation_id.is_(None),
                Proposal.subject_type == subject_type,
                Proposal.subject_id == subject_id,
                Proposal.status == "open",
            )
            .with_for_update()
        )
        if current is None or current.created_at >= based_on or started(steps_of(current)):
            return False
        await self.db.execute(scoped_delete(Proposal, self.biz).where(Proposal.id == current.id))
        log_outcome(self.biz, source_of(current), current.created_at, "expired")
        return True

    async def _memories(self) -> list[str]:
        notes = await self.db.scalars(
            scoped(Note, self.biz)
            .where(Note.parent_type == "business", Note.parent_id == self.biz)
            .order_by(Note.created_at, Note.id)
        )
        return [f"business note: {note.body}" for note in notes.all()]

    def _when(self, moment: datetime) -> str:
        return format_day_and_time(self.locale, moment, self.business.timezone)

    def _money(self, cents: int, currency: str) -> str:
        return format_money(self.locale, cents, currency)

    async def _client_facts(self, client: Client) -> list[str]:
        facts = [
            f"business: {self.business.name}",
            f"client: {client.name}",
            f"now: {self._when(self.now)}",
        ]
        visits = await self.db.execute(
            scoped(Booking, self.biz, soft_delete=True)
            .add_columns(Item.name)
            .join(Slot, Slot.id == Booking.slot_id)
            .join(Item, Item.id == Slot.item_id)
            .where(
                Booking.client_id == client.id,
                Booking.starts_at > self.now,
                Booking.status.in_(("pending", "confirmed")),
            )
            .order_by(Booking.starts_at)
            .limit(UPCOMING)
        )
        for booking, service in visits.tuples():
            facts.append(f"upcoming visit: {service} on {self._when(booking.starts_at)}")
        invoices = await self.db.scalars(
            scoped(Invoice, self.biz).where(
                Invoice.client_id == client.id,
                ledger.invoice_status_expr().in_(("sent", "partial", "overdue")),
            )
        )
        for invoice in invoices.all():
            owed = await ledger.invoice_balance(self.db, invoice)
            due = f", due {self._when(invoice.due_at)}" if invoice.due_at else ""
            facts.append(
                f"invoice {invoice.number}: {self._money(owed, invoice.currency)} owing{due}"
            )
        return facts

    async def _payment_facts(self, payment: Payment) -> list[str]:
        client = (
            await self.db.scalar(
                scoped(Client, self.biz)
                .with_only_columns(Client.name)
                .where(Client.id == payment.client_id)
            )
            if payment.client_id
            else None
        )
        facts = [f"business: {self.business.name}"]
        if client is not None:
            facts.append(f"client: {client}")
        paid = f" on {self._when(payment.paid_at)}" if payment.paid_at else ""
        facts.append(f"payment: {self._money(payment.amount_cents, payment.currency)}{paid}")
        if payment.dispute_reason:
            facts.append(f"dispute reason: {payment.dispute_reason}")
        if payment.invoice_id is not None:
            invoice = await self.db.scalar(
                scoped(Invoice, self.biz).where(Invoice.id == payment.invoice_id)
            )
            if invoice is not None:
                issued = f", issued {self._when(invoice.issued_at)}" if invoice.issued_at else ""
                facts.append(
                    f"invoice {invoice.number}: "
                    f"{self._money(invoice.total_cents, invoice.currency)}{issued}"
                )
                lines = await self.db.scalars(
                    scoped(Line, self.biz)
                    .where(Line.invoice_id == invoice.id)
                    .order_by(Line.position)
                )
                facts.extend(
                    f"invoice line: {line.description}, "
                    f"{self._money(line.amount_cents, invoice.currency)}"
                    for line in lines.all()
                )
        visit = await self._visit_of(payment)
        if visit is not None:
            booking, service = visit
            facts.append(f"visit: {service} on {self._when(booking.starts_at)}, {booking.status}")
            if booking.checked_in_at is not None:
                facts.append(f"checked in: {self._when(booking.checked_in_at)}")
            if booking.completed_at is not None:
                facts.append(f"completed: {self._when(booking.completed_at)}")
        if payment.client_id is not None:
            signed = (
                await self.db.execute(
                    scoped(Signature, self.biz)
                    .add_columns(Contract.name)
                    .join(Contract, Contract.id == Signature.contract_id)
                    .where(
                        Signature.client_id == payment.client_id,
                        Signature.status == "signed",
                        Signature.signed_at.is_not(None),
                    )
                    .order_by(Signature.signed_at.desc())
                    .limit(1)
                )
            ).first()
            if signed is not None and signed[0].signed_at is not None:
                facts.append(f"signed agreement: {signed[1]}, {self._when(signed[0].signed_at)}")
        return facts

    async def _visit_of(self, payment: Payment) -> tuple[Booking, str] | None:
        """The visit the payment was for: its own booking, or the one its invoice billed."""
        stmt = (
            scoped(Booking, self.biz)
            .add_columns(Item.name)
            .join(Slot, Slot.id == Booking.slot_id)
            .join(Item, Item.id == Slot.item_id)
        )
        if payment.booking_id is not None:
            stmt = stmt.where(Booking.id == payment.booking_id)
        elif payment.invoice_id is not None:
            stmt = stmt.where(Booking.invoice_id == payment.invoice_id)
        else:
            return None
        visit = (await self.db.execute(stmt.order_by(Booking.starts_at).limit(1))).first()
        return None if visit is None else (visit[0], visit[1])

    async def _client_texts(self, client_id: str) -> list[str]:
        thread = await self.db.scalar(
            scoped(Thread, self.biz)
            .with_only_columns(Thread.id)
            .where(Thread.client_id == client_id)
            .order_by(Thread.updated_at.desc())
            .limit(1)
        )
        return [] if thread is None else await self._conversation(thread)

    async def _conversation(self, thread_id: str) -> list[str]:
        return _lines(await self._messages(thread_id))

    async def _messages(self, thread_id: str) -> list[Message]:
        """The thread's recent texts with the client, oldest first; group texts aren't a reply."""
        recent = await self.db.scalars(
            scoped(Message, self.biz)
            .where(
                Message.thread_id == thread_id,
                Message.body.is_not(None),
                Message.broadcast_id.is_(None),
                Message.slot_id.is_(None),
            )
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(HISTORY)
        )
        return list(reversed(recent.all()))


def _lines(messages: Sequence[Message]) -> list[str]:
    return [
        f"{'client' if message.direction == 'in' else 'business'}: "
        f"{without_links(message.body or '')}"
        for message in messages
    ]
