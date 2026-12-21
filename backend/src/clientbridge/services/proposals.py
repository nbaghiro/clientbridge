"""Changes the assistant prepared, run through the app's own routes once a person approves them."""

import asyncio
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import cache
from typing import Literal, Protocol

import httpx
from fastapi import Request
from sqlalchemy import and_, delete, exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.routing import compile_path
from starlette.types import ASGIApp

from clientbridge.core import clock
from clientbridge.core.command import Command, run_command
from clientbridge.core.db import transaction
from clientbridge.core.deps import Principal, assert_role
from clientbridge.core.errors import AppError, Conflict, Forbidden, NotFound, Unprocessable
from clientbridge.core.scoping import scoped, scoped_delete
from clientbridge.integrations.llm import assistant_offered
from clientbridge.integrations.locks import Locks
from clientbridge.models.assistant import Conversation, Proposal, ProposalSubject
from clientbridge.models.billing import Invoice
from clientbridge.models.business import Business
from clientbridge.models.messaging import Message
from clientbridge.models.payments import Payment
from clientbridge.schemas.proposals import (
    ApprovalOut,
    ProposalOut,
    ProposalSource,
    ProposalStep,
    StepEdit,
)
from clientbridge.services.plans import plan_access

PLAYBOOK_SOURCES: dict[ProposalSubject, ProposalSource] = {
    "thread": "reply",
    "invoice": "follow_up",
    "payment": "dispute_evidence",
}
LIFETIMES: dict[ProposalSource, timedelta] = {
    "reply": timedelta(days=3),
    "follow_up": timedelta(days=7),
}
DISMISS_SECONDS = 60
DECIDED_RETENTION = timedelta(days=30)
CONVERSATION_RETENTION = timedelta(days=30)
LONGEST_SNOOZE = timedelta(days=30)
_STEP_SECONDS = 60
# time to claim and record around the steps, each of which is cut off at _STEP_SECONDS
_RECORD_SECONDS = 60
# stored on a step while its route runs, so a run that dies mid-step replays the same request
_RUNNING: dict[str, object] = {"running": True}
_STEP_METHODS = frozenset({"POST", "PATCH", "PUT", "DELETE"})
_OWN_ROUTES = ("/v1/proposals", "/v1/assistant")
# these routes' bodies take notify, which tells the client unless a step turns it off
NOTIFYING_ROUTES = frozenset(
    {
        "POST /v1/bookings",
        "PATCH /v1/bookings/{booking_id}",
        "POST /v1/classes/{slot_id}/roster",
        "POST /v1/programs/{program_id}/enrolments",
        "POST /v1/payments/{payment_id}/refund",
    }
)
# a body field other than notify that tells the client, read with the route's own default
TELLING_FLAGS: dict[str, Callable[[Mapping[str, object]], bool]] = {
    "POST /v1/invoices": lambda body: body.get("send") is True,
    "POST /v1/estimates": lambda body: body.get("send") is True,
    "POST /v1/invoices/{invoice_id}/payments": lambda body: body.get("send_receipt") is not False,
    "POST /v1/recurrences": lambda body: body.get("confirmation") != "none",
    "POST /v1/gift-cards": lambda body: body.get("recipient") is not None,
}
_FORWARDED = ("cookie", "x-session-token", "origin", "x-business-id", "x-expected-user")

ProposalOutcome = Literal["approved", "edited", "dismissed", "expired", "failed"]

_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Called:
    status: int
    body: dict[str, object]


class RouteCaller(Protocol):
    async def call(
        self, method: str, path: str, body: dict[str, object], idempotency_key: str
    ) -> Called: ...


class AppRouteCaller:
    """Calls a /v1 route inside this process with the approver's own credential and headers."""

    def __init__(self, app: ASGIApp, headers: dict[str, str], base_url: str) -> None:
        self.app = app
        self.headers = headers
        self.base_url = base_url

    async def call(
        self, method: str, path: str, body: dict[str, object], idempotency_key: str
    ) -> Called:
        async with httpx.AsyncClient(
            # a route that crashes answers 500 here instead of raising into the approval
            transport=httpx.ASGITransport(app=self.app, raise_app_exceptions=False),
            base_url=self.base_url,
        ) as client:
            response = await client.request(
                method,
                path,
                json=body if method != "GET" else None,
                headers=self.headers
                if method == "GET"
                else {**self.headers, "Idempotency-Key": idempotency_key},
            )
        payload: object = (
            response.json()
            if response.headers.get("content-type", "").startswith("application/json")
            else None
        )
        # a read that answers a list keeps it, so the assistant's read tools see every row
        return Called(
            response.status_code,
            {"rows": payload} if isinstance(payload, list) else _object(payload),
        )


def get_route_caller(request: Request) -> RouteCaller:
    headers = {name: value for name in _FORWARDED if (value := request.headers.get(name))}
    return AppRouteCaller(request.app, headers, str(request.base_url))


def _object(value: object) -> dict[str, object]:
    if not isinstance(value, dict):
        return {}
    return {str(key): item for key, item in value.items()}


def approving(idempotency_key: str | None) -> str | None:
    """The proposal a route is running a step of, from the key the run sends."""
    if idempotency_key is None or not idempotency_key.startswith("prp_"):
        return None
    return idempotency_key.partition(":")[0]


async def expire_for(
    db: AsyncSession,
    business_id: str,
    subject_type: ProposalSubject,
    subject_id: str,
    *,
    keep: str | None = None,
) -> None:
    """Deletes the subject's open playbook proposal, except one whose step is running."""
    stmt = scoped_delete(Proposal, business_id).where(
        Proposal.subject_type == subject_type,
        Proposal.subject_id == subject_id,
        Proposal.status == "open",
        Proposal.conversation_id.is_(None),
        ~Proposal.steps.contains([{"result": _RUNNING}]),
    )
    if keep is not None:
        stmt = stmt.where(Proposal.id != keep)
    expired = await db.execute(stmt.returning(Proposal.created_at))
    for (created_at,) in expired.tuples():
        log_outcome(business_id, PLAYBOOK_SOURCES.get(subject_type), created_at, "expired")


def log_outcome(
    business_id: str,
    source: ProposalSource | None,
    created_at: datetime,
    outcome: ProposalOutcome,
) -> None:
    """One content-free line per decided or expired proposal, for the pilot's measures."""
    _log.info(
        "assistant proposal",
        extra={
            "business": business_id,
            "playbook": source,
            "outcome": outcome,
            "age_seconds": round((clock.now() - created_at).total_seconds()),
        },
    )


async def run_prune_proposals(db: AsyncSession, now: datetime) -> int:
    """Deletes expired playbook proposals, decided ones and conversations after 30 days."""
    disputed = select(Payment.id).where(
        Payment.id == Proposal.subject_id,
        Payment.dispute_respond_by > now,
    )
    playbook_open = and_(Proposal.status == "open", Proposal.conversation_id.is_(None))
    result = await db.execute(
        delete(Proposal)
        .where(
            or_(
                and_(Proposal.status != "open", Proposal.updated_at < now - DECIDED_RETENTION),
                and_(
                    playbook_open,
                    Proposal.subject_type == "thread",
                    Proposal.created_at < now - LIFETIMES["reply"],
                ),
                and_(
                    playbook_open,
                    Proposal.subject_type == "invoice",
                    Proposal.created_at < now - LIFETIMES["follow_up"],
                ),
                and_(playbook_open, Proposal.subject_type == "payment", ~exists(disputed)),
            )
        )
        .returning(
            Proposal.business_id,
            Proposal.status,
            Proposal.subject_type,
            Proposal.conversation_id,
            Proposal.created_at,
        )
    )
    pruned = 0
    for business_id, status, subject_type, conversation_id, created_at in result.tuples():
        pruned += 1
        if status == "open" and conversation_id is None and subject_type is not None:
            log_outcome(business_id, PLAYBOOK_SOURCES.get(subject_type), created_at, "expired")
    # a conversation's own proposals go with it
    await db.execute(
        delete(Conversation).where(Conversation.updated_at < now - CONVERSATION_RETENTION)
    )
    await db.commit()
    return pruned


async def assert_assistant_on(db: AsyncSession, business_id: str) -> Business:
    """Refuses unless the assistant is offered, turned on by the owner and the plan is live."""
    business = await db.get(Business, business_id)
    if (
        business is None
        or not business.assistant_enabled
        or not assistant_offered(business_id)
        or plan_access(business, clock.now()) == "lapsed"
    ):
        raise Forbidden("the assistant is off for this business", code="assistant_off")
    return business


def _stale_error() -> AppError:
    return Conflict("this proposal is out of date", code="proposal_stale")


def _gone() -> AppError:
    return NotFound("this proposal is no longer open", code="proposal_stale")


def _steps(proposal: Proposal) -> list[ProposalStep]:
    return [ProposalStep.model_validate(step) for step in proposal.steps]


def _succeeded(step: ProposalStep) -> bool:
    status = step.result.get("status") if step.result is not None else None
    return isinstance(status, int) and status < 400


def _running(step: ProposalStep) -> bool:
    return step.result is not None and step.result.get("running") is True


def _errored(step: ProposalStep) -> bool:
    return step.result is not None and not _succeeded(step) and not _running(step)


def _lapsed(proposal: Proposal, steps: Sequence[ProposalStep], now: datetime) -> bool:
    """A step still marked running after the run's lock ran out, so its process died."""
    held = timedelta(seconds=_hold_seconds(proposal))
    return any(_running(step) for step in steps) and proposal.updated_at + held <= now


def steps_of(proposal: Proposal) -> list[ProposalStep]:
    return _steps(proposal)


def started(steps: Sequence[ProposalStep]) -> bool:
    """A step has had an effect, or may have, so a later change to the subject may be its own."""
    return any(_succeeded(step) or _running(step) for step in steps)


@cache
def _route_labels() -> tuple[tuple[str, str, re.Pattern[str], str], ...]:
    from clientbridge.services.assistant import ROUTE_TOOLS  # assistant imports this module

    return tuple(
        (template, template.partition(" ")[0], compile_path(template.partition(" ")[2])[0], label)
        for template, (label, _) in ROUTE_TOOLS.items()
    )


def _template(step: ProposalStep) -> tuple[str, str] | None:
    """The registry route a step calls, with its label."""
    method, _, target = step.route.partition(" ")
    path = target.partition("?")[0]
    for template, verb, pattern, label in _route_labels():
        if verb == method and pattern.fullmatch(path):
            return template, label
    return None


def contacts_client(step: ProposalStep) -> bool:
    found = _template(step)
    if found is None:
        return False
    template, label = found
    if label == "outbound":
        return True
    if template in NOTIFYING_ROUTES:
        return step.body.get("notify") is not False
    telling = TELLING_FLAGS.get(template)
    return telling is not None and telling(step.body)


def run_order(steps: Sequence[ProposalStep]) -> list[int]:
    """Steps that contact a client run last, so an earlier failure never leaves one sent alone."""
    return sorted(range(len(steps)), key=lambda i: contacts_client(steps[i]))


def _route(step: ProposalStep) -> tuple[str, str] | None:
    method, _, path = step.route.partition(" ")
    if method not in _STEP_METHODS or not path.startswith("/v1/") or path.startswith(_OWN_ROUTES):
        return None
    return method, path


def _result(called: Called) -> dict[str, object]:
    if called.status < 400:
        return {"status": called.status, "id": called.body.get("id")}
    error = called.body.get("error")
    return {"status": called.status, "error": error if isinstance(error, str) else "step_failed"}


def lifetime_ended(proposal: Proposal, now: datetime) -> bool:
    """A reply or follow-up past its lifetime; dispute evidence ends with its due date instead."""
    source = source_of(proposal)
    return source in LIFETIMES and proposal.created_at + LIFETIMES[source] <= now


def _hold_seconds(proposal: Proposal) -> int:
    """How long a run can take, so its lock lapses only when the process running it has died."""
    return len(proposal.steps) * _STEP_SECONDS + _RECORD_SECONDS


def source_of(proposal: Proposal) -> ProposalSource | None:
    if proposal.conversation_id is not None:
        return "chat"
    return PLAYBOOK_SOURCES.get(proposal.subject_type) if proposal.subject_type else None


class ProposalService:
    def __init__(self, db: AsyncSession, principal: Principal, locks: Locks) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id
        self.locks = locks

    async def get(self, proposal_id: str) -> ProposalOut:
        await assert_assistant_on(self.db, self.biz)
        return await self.out(await self._visible(proposal_id))

    async def approve(
        self, proposal_id: str, edits: Sequence[StepEdit], caller: RouteCaller
    ) -> ProposalOut:
        """Runs each unfinished step through its route; a failed step leaves the proposal open."""
        await assert_assistant_on(self.db, self.biz)
        proposal = await self._visible(proposal_id)
        if proposal.status == "approved" and not edits:
            return await self.out(proposal)
        key = f"proposal:{proposal.id}"
        token = await self.locks.acquire(key, _hold_seconds(proposal))
        if token is None:
            raise Conflict("someone else is approving this proposal", code="proposal_busy")
        try:
            proposal = await self._claim(proposal.id, edits)
            if proposal.status == "open":
                await self._run(proposal, caller, edited=bool(edits))
        finally:
            await self.locks.release(key, token)
        return await self.out(proposal)

    async def approve_many(self, ids: Sequence[str], caller: RouteCaller) -> list[ApprovalOut]:
        await assert_assistant_on(self.db, self.biz)
        approvals: list[ApprovalOut] = []
        for proposal_id in dict.fromkeys(ids):
            try:
                approved = await self.approve(proposal_id, (), caller)
            except AppError as error:
                approvals.append(ApprovalOut(id=proposal_id, error=error.code))
                continue
            approvals.append(ApprovalOut(id=proposal_id, proposal=approved))
        return approvals

    async def answer(self, proposal_id: str, text: str, caller: RouteCaller) -> ProposalOut:
        """Saves the question with the owner's answer as the asking step's text, then approves."""
        await assert_assistant_on(self.db, self.biz)
        proposal = await self._visible(proposal_id)
        steps = _steps(proposal)
        asking = next((i for i, step in enumerate(steps) if step.question), None)
        if asking is None:
            raise Unprocessable("this proposal asks no question", code="proposal_no_question")
        from clientbridge.services.notes import MEMORY_CHARS, MEMORY_LIMITS  # notes imports this

        # the memory reads on its own in every later draft, so it keeps what it answers
        memory = f"{steps[asking].question} {text}"
        parent = steps[asking].body.get("parent_type")
        if parent in MEMORY_LIMITS and len(memory) > MEMORY_CHARS:
            raise Unprocessable(
                f"the question and answer are kept together in at most {MEMORY_CHARS} characters",
                code="answer_too_long",
            )
        return await self.approve(proposal_id, [StepEdit(step=asking, text=memory)], caller)

    async def dismiss(self, proposal_id: str) -> ProposalOut:
        await assert_assistant_on(self.db, self.biz)
        proposal = await self._visible(proposal_id)
        if proposal.status == "dismissed":
            return await self.out(proposal)
        key = f"proposal:{proposal.id}"
        token = await self.locks.acquire(key, DISMISS_SECONDS)
        if token is None:
            raise Conflict("someone else is approving this proposal", code="proposal_busy")
        try:

            async def run(cmd: Command) -> ProposalOut:
                current = await self._fresh(proposal.id)
                if current.status == "approved":
                    raise _stale_error()
                if current.status == "open":
                    current.status = "dismissed"
                    current.decided_by = self.principal.user_id
                    current.snoozed_until = None
                    await self.db.flush()
                    cmd.record("proposal.dismiss", entity_type="proposal", entity_id=current.id)
                    log_outcome(self.biz, source_of(current), current.created_at, "dismissed")
                return await self.out(current)

            return await run_command(
                self.db,
                self.principal,
                action="proposal.dismiss",
                run=run,
                response_model=ProposalOut,
            )
        finally:
            await self.locks.release(key, token)

    async def snooze(self, proposal_id: str, until: datetime) -> ProposalOut:
        await assert_assistant_on(self.db, self.biz)
        now = clock.now()
        if until <= now or until > now + LONGEST_SNOOZE:
            raise Unprocessable(
                "snooze until a time in the next 30 days", code="snooze_out_of_range"
            )
        proposal = await self._visible(proposal_id)

        async def run(cmd: Command) -> ProposalOut:
            current = await self._fresh(proposal.id)
            if current.status != "open":
                raise _stale_error()
            # a card past its expiry is gone, so a snooze can't outlast it
            expires_at = await self._expires_at(current)
            if expires_at is not None and until > expires_at:
                raise Unprocessable(
                    "snooze until a time before the proposal expires", code="snooze_out_of_range"
                )
            current.snoozed_until = until
            await self.db.flush()
            cmd.record(
                "proposal.snooze",
                entity_type="proposal",
                entity_id=current.id,
                changes={"until": until.isoformat()},
            )
            return await self.out(current)

        return await run_command(
            self.db, self.principal, action="proposal.snooze", run=run, response_model=ProposalOut
        )

    async def out(self, proposal: Proposal) -> ProposalOut:
        await self.db.refresh(proposal)
        steps = _steps(proposal)
        expires_at = await self._expires_at(proposal)
        now = clock.now()
        ran = started(steps)
        stale = proposal.status == "open" and not ran and await self._stale(proposal)
        return ProposalOut(
            id=proposal.id,
            subject_type=proposal.subject_type,
            subject_id=proposal.subject_id,
            conversation_id=proposal.conversation_id,
            status=proposal.status,
            steps=steps,
            snoozed_until=proposal.snoozed_until,
            decided_by=proposal.decided_by,
            created_at=proposal.created_at,
            updated_at=proposal.updated_at,
            source=source_of(proposal),
            expires_at=expires_at,
            stale=stale or (expires_at is not None and expires_at <= now and not ran),
            failed=proposal.status == "open"
            and (any(_errored(step) for step in steps) or _lapsed(proposal, steps, now)),
            snoozed=proposal.snoozed_until is not None and proposal.snoozed_until > now,
        )

    async def _fresh(self, proposal_id: str) -> Proposal:
        proposal = await self.db.scalar(
            scoped(Proposal, self.biz)
            .where(Proposal.id == proposal_id)
            .execution_options(populate_existing=True)
        )
        if proposal is None:
            raise _gone()
        return proposal

    async def _visible(self, proposal_id: str) -> Proposal:
        """Playbook work is for owners and admins; a conversation's only for its person."""
        proposal = await self._fresh(proposal_id)
        if proposal.conversation_id is None:
            assert_role(
                self.principal,
                "owner",
                "admin",
                message="only an owner or admin can review prepared work",
            )
            return proposal
        asker = await self.db.scalar(
            scoped(Conversation, self.biz)
            .with_only_columns(Conversation.user_id)
            .where(Conversation.id == proposal.conversation_id)
        )
        if asker != self.principal.user_id:
            raise _gone()
        return proposal

    async def _claim(self, proposal_id: str, edits: Sequence[StepEdit]) -> Proposal:
        """Checks under the lock, in one short transaction, that the proposal can still run."""
        stale = False
        async with transaction(self.db):
            proposal = await self._fresh(proposal_id)
            if proposal.status == "dismissed":
                raise _stale_error()
            steps = _steps(proposal)
            ran = started(steps)
            if edits and (ran or proposal.status != "open"):
                raise Conflict("a step has run, so the draft can't change", code="proposal_started")
            if proposal.status != "open":
                return proposal
            if not ran and await self._outdated(proposal):
                stale = True
                if proposal.conversation_id is None:
                    await self.db.delete(proposal)
                    log_outcome(self.biz, source_of(proposal), proposal.created_at, "expired")
            else:
                for edit in edits:
                    if edit.step >= len(steps):
                        raise Unprocessable(
                            "the proposal has no such step", code="proposal_no_step"
                        )
                    steps[edit.step] = _edited(steps[edit.step], edit.text)
                if edits:
                    proposal.steps = [step.model_dump() for step in steps]
                    await self.db.flush()
        if stale:
            raise _stale_error()
        return proposal

    async def _run(self, proposal: Proposal, caller: RouteCaller, *, edited: bool) -> None:
        proposal_id, steps = proposal.id, _steps(proposal)
        source, created_at = source_of(proposal), proposal.created_at
        for index in run_order(steps):
            step = steps[index]
            if _succeeded(step):
                continue
            route = _route(step)
            if route is None:
                result: dict[str, object] = {"status": 422, "error": "step_refused"}
            else:
                steps[index] = step.model_copy(update={"result": dict(_RUNNING)})
                await self._record(proposal_id, steps)
                result = await self._call(caller, route, step.body, f"{proposal_id}:{index}")
            steps[index] = step.model_copy(update={"result": result})
            await self._record(proposal_id, steps)
            if not _succeeded(steps[index]):
                log_outcome(self.biz, source, created_at, "failed")
                return

        async def decide(cmd: Command) -> ProposalOut:
            current = await self._fresh(proposal_id)
            current.status = "approved"
            current.decided_by = self.principal.user_id
            current.snoozed_until = None
            await self.db.flush()
            cmd.record("proposal.approve", entity_type="proposal", entity_id=current.id)
            log_outcome(self.biz, source, created_at, "edited" if edited else "approved")
            return await self.out(current)

        await run_command(
            self.db,
            self.principal,
            action="proposal.approve",
            run=decide,
            response_model=ProposalOut,
        )

    async def _record(self, proposal_id: str, steps: Sequence[ProposalStep]) -> None:
        async with transaction(self.db):
            current = await self._fresh(proposal_id)
            current.steps = [each.model_dump() for each in steps]
            await self.db.flush()

    async def _call(
        self, caller: RouteCaller, route: tuple[str, str], body: dict[str, object], key: str
    ) -> dict[str, object]:
        """The step's result; one that runs too long stays running, so a retry replays its key."""
        try:
            called = await asyncio.wait_for(caller.call(*route, body, key), _STEP_SECONDS)
        except TimeoutError as error:
            raise AppError(
                "the step is taking too long, approve again to finish it",
                code="proposal_step_timeout",
                status_code=504,
            ) from error
        return _result(called)

    async def _outdated(self, proposal: Proposal) -> bool:
        expires_at = await self._expires_at(proposal)
        if expires_at is not None and expires_at <= clock.now():
            return True
        return await self._stale(proposal)

    async def _expires_at(self, proposal: Proposal) -> datetime | None:
        source = source_of(proposal)
        if source in LIFETIMES:
            return proposal.created_at + LIFETIMES[source]
        if source == "dispute_evidence":
            return await self.db.scalar(
                scoped(Payment, self.biz)
                .with_only_columns(Payment.dispute_respond_by)
                .where(Payment.id == proposal.subject_id)
            )
        return None

    async def _stale(self, proposal: Proposal) -> bool:
        """A playbook's subject changed, or is gone, since the proposal was made."""
        subject_id, made = proposal.subject_id, proposal.created_at
        # a chat or wrap-up card's own steps check their record when they run
        if proposal.conversation_id is not None or subject_id is None:
            return False
        if proposal.subject_type == "thread":
            # a broadcast or class text reaches many threads but answers none of them
            newer = await self.db.scalar(
                scoped(Message, self.biz)
                .with_only_columns(Message.id)
                .where(
                    Message.thread_id == subject_id,
                    Message.created_at > made,
                    Message.broadcast_id.is_(None),
                    Message.slot_id.is_(None),
                )
                .limit(1)
            )
            return newer is not None
        if proposal.subject_type == "invoice":
            updated_at = await self.db.scalar(
                scoped(Invoice, self.biz)
                .with_only_columns(Invoice.updated_at)
                .where(Invoice.id == subject_id)
            )
        elif proposal.subject_type == "payment":
            updated_at = await self.db.scalar(
                scoped(Payment, self.biz)
                .with_only_columns(Payment.updated_at)
                .where(Payment.id == subject_id)
            )
        else:
            return False
        return updated_at is None or updated_at > made


def _edited(step: ProposalStep, text: str) -> ProposalStep:
    if not isinstance(step.body.get("body"), str):
        raise Unprocessable("this step has no text to edit", code="proposal_no_text")
    return step.model_copy(update={"body": {**step.body, "body": text}})
