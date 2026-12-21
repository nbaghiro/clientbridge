from typing import Annotated

from fastapi import APIRouter, Depends

from clientbridge.core.deps import CurrentPrincipal, DbSession, JobsDep
from clientbridge.integrations.locks import Locks, get_locks
from clientbridge.schemas.proposals import (
    ApprovalOut,
    ProposalAnswer,
    ProposalApprove,
    ProposalOut,
    ProposalsApprove,
    ProposalSnooze,
)
from clientbridge.services.playbooks import start_playbooks
from clientbridge.services.proposals import ProposalService, RouteCaller, get_route_caller

router = APIRouter(prefix="/proposals", tags=["proposals"])

LocksDep = Annotated[Locks, Depends(get_locks)]
CallerDep = Annotated[RouteCaller, Depends(get_route_caller)]


@router.post("/approve", response_model=list[ApprovalOut])
async def approve_proposals(
    body: ProposalsApprove,
    principal: CurrentPrincipal,
    db: DbSession,
    locks: LocksDep,
    caller: CallerDep,
) -> list[ApprovalOut]:
    return await ProposalService(db, principal, locks).approve_many(body.ids, caller)


@router.get("/{proposal_id}", response_model=ProposalOut)
async def get_proposal(
    proposal_id: str, principal: CurrentPrincipal, db: DbSession, locks: LocksDep
) -> ProposalOut:
    return await ProposalService(db, principal, locks).get(proposal_id)


@router.post("/{proposal_id}/approve", response_model=ProposalOut)
async def approve_proposal(
    proposal_id: str,
    body: ProposalApprove,
    principal: CurrentPrincipal,
    db: DbSession,
    locks: LocksDep,
    caller: CallerDep,
) -> ProposalOut:
    return await ProposalService(db, principal, locks).approve(proposal_id, body.edits, caller)


@router.post("/{proposal_id}/answer", response_model=ProposalOut)
async def answer_proposal(
    proposal_id: str,
    body: ProposalAnswer,
    principal: CurrentPrincipal,
    db: DbSession,
    locks: LocksDep,
    caller: CallerDep,
    jobs: JobsDep,
) -> ProposalOut:
    answered = await ProposalService(db, principal, locks).answer(proposal_id, body.text, caller)
    # the thread's reply can now be drafted with the answer
    if answered.subject_type == "thread" and answered.subject_id is not None:
        await start_playbooks(db, jobs, principal.business_id, answered.subject_id, answered.id)
    return answered


@router.post("/{proposal_id}/dismiss", response_model=ProposalOut)
async def dismiss_proposal(
    proposal_id: str, principal: CurrentPrincipal, db: DbSession, locks: LocksDep
) -> ProposalOut:
    return await ProposalService(db, principal, locks).dismiss(proposal_id)


@router.post("/{proposal_id}/snooze", response_model=ProposalOut)
async def snooze_proposal(
    proposal_id: str,
    body: ProposalSnooze,
    principal: CurrentPrincipal,
    db: DbSession,
    locks: LocksDep,
) -> ProposalOut:
    return await ProposalService(db, principal, locks).snooze(proposal_id, body.until)
