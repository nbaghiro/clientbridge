"""Changes the assistant prepared, run through the app's own routes once a person approves them."""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import cache
from typing import Protocol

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
# longer than the gateway's 90-second timeout, so a run it cut off has ended
CLAIM_SECONDS = 120
DECIDED_RETENTION = timedelta(days=30)
CONVERSATION_RETENTION = timedelta(days=30)
LONGEST_SNOOZE = timedelta(days=30)
_STEP_SECONDS = 60.0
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
_FORWARDED = ("cookie", "x-session-token", "origin", "x-business-id", "x-expected-user")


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
            transport=httpx.ASGITransport(app=self.app),
            base_url=self.base_url,
            timeout=_STEP_SECONDS,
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
    """Deletes the subject's open playbook proposal, except the one whose step is running."""
    stmt = scoped_delete(Proposal, business_id).where(
        Proposal.subject_type == subject_type,
        Proposal.subject_id == subject_id,
        Proposal.status == "open",
        Proposal.conversation_id.is_(None),
    )
    if keep is not None:
        stmt = stmt.where(Proposal.id != keep)
    await db.execute(stmt)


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
        .returning(Proposal.id)
    )
    pruned = len(result.all())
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


def _errored(step: ProposalStep) -> bool:
    return step.result is not None and not _succeeded(step)


def _ran(steps: Sequence[ProposalStep]) -> bool:
    """A step has been tried, so a later change to the subject may be the run's own."""
    return any(step.result is not None for step in steps)


@cache
def _route_labels() -> tuple[tuple[str, str, re.Pattern[str], str], ...]:
    from clientbridge.services.assistant import ROUTE_TOOLS  # assistant imports this module

    return tuple(
        (template, template.partition(" ")[0], compile_path(template.partition(" ")[2])[0], label)
        for template, (label, _) in ROUTE_TOOLS.items()
    )


def _template(step: ProposalStep) -> tuple[str, str] | None:
    """The registry route a step calls, with its label."""
    method, _, path = step.route.partition(" ")
    for template, verb, pattern, label in _route_labels():
        if verb == method and pattern.fullmatch(path):
            return template, label
    return None


def contacts_client(step: ProposalStep) -> bool:
    found = _template(step)
    if found is None:
        return False
    template, label = found
    return label == "outbound" or (
        template in NOTIFYING_ROUTES and step.body.get("notify") is not False
    )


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
        token = await self.locks.acquire(key, CLAIM_SECONDS)
        if token is None:
            raise Conflict("someone else is approving this proposal", code="proposal_busy")
        try:
            proposal = await self._claim(proposal.id, edits)
            if proposal.status == "open":
                await self._run(proposal, caller)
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
        """Saves the owner's answer as the asking step's text, then approves the proposal."""
        await assert_assistant_on(self.db, self.biz)
        proposal = await self._visible(proposal_id)
        asking = next((i for i, step in enumerate(_steps(proposal)) if step.question), None)
        if asking is None:
            raise Unprocessable("this proposal asks no question", code="proposal_no_question")
        return await self.approve(proposal_id, [StepEdit(step=asking, text=text)], caller)

    async def dismiss(self, proposal_id: str) -> ProposalOut:
        await assert_assistant_on(self.db, self.biz)
        proposal = await self._visible(proposal_id)
        if proposal.status == "dismissed":
            return await self.out(proposal)
        key = f"proposal:{proposal.id}"
        token = await self.locks.acquire(key, CLAIM_SECONDS)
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
        started = _ran(steps)
        stale = proposal.status == "open" and not started and await self._stale(proposal)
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
            stale=stale or (expires_at is not None and expires_at <= now and not started),
            failed=proposal.status == "open" and any(_errored(step) for step in steps),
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
            started = _ran(steps)
            if edits and (started or proposal.status != "open"):
                raise Conflict("a step has run, so the draft can't change", code="proposal_started")
            if proposal.status != "open":
                return proposal
            if not started and await self._outdated(proposal):
                stale = True
                if proposal.conversation_id is None:
                    await self.db.delete(proposal)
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

    async def _run(self, proposal: Proposal, caller: RouteCaller) -> None:
        proposal_id, steps = proposal.id, _steps(proposal)
        for index in run_order(steps):
            step = steps[index]
            if _succeeded(step):
                continue
            route = _route(step)
            result = (
                _result(await caller.call(*route, step.body, f"{proposal_id}:{index}"))
                if route is not None
                else {"status": 422, "error": "step_refused"}
            )
            steps[index] = step.model_copy(update={"result": result})
            # a hand-sent reply or a settled payment may have expired it while the step ran
            async with transaction(self.db):
                current = await self._fresh(proposal_id)
                current.steps = [each.model_dump() for each in steps]
                await self.db.flush()
            if not _succeeded(steps[index]):
                return

        async def decide(cmd: Command) -> ProposalOut:
            current = await self._fresh(proposal_id)
            current.status = "approved"
            current.decided_by = self.principal.user_id
            current.snoozed_until = None
            await self.db.flush()
            cmd.record("proposal.approve", entity_type="proposal", entity_id=current.id)
            return await self.out(current)

        await run_command(
            self.db,
            self.principal,
            action="proposal.approve",
            run=decide,
            response_model=ProposalOut,
        )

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
            newer = await self.db.scalar(
                scoped(Message, self.biz)
                .with_only_columns(Message.id)
                .where(Message.thread_id == subject_id, Message.created_at > made)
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
