from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints

from clientbridge.core.mirrors import Mirror
from clientbridge.models.assistant import Proposal, ProposalStatus, ProposalSubject

ProposalSource = Literal["reply", "follow_up", "dispute_evidence", "chat"]

APPROVE_MANY_LIMIT = 50
# the longest text a step's route takes, dispute evidence; each route still checks its own field
StepText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20000)]


class ProposalStep(BaseModel):
    route: str = Field(
        description="The method and /v1 path the step calls, such as POST /v1/messages"
    )
    body: dict[str, object]
    result: dict[str, object] | None = Field(
        default=None,
        description="Set once the step has run: its status, and its error if it failed",
    )
    question: str | None = Field(
        default=None, description="What the owner is asked; their answer becomes the step's text"
    )


class ProposalOut(Mirror):
    mirrors = Proposal

    id: str
    subject_type: ProposalSubject | None
    subject_id: str | None
    conversation_id: str | None
    status: ProposalStatus
    steps: list[ProposalStep]
    snoozed_until: datetime | None
    decided_by: str | None
    created_at: datetime
    updated_at: datetime
    source: ProposalSource | None = Field(
        description="The playbook that prepared it, or chat for a conversation's proposal"
    )
    expires_at: datetime | None
    stale: bool = Field(description="The subject changed after the proposal was made")
    failed: bool = Field(description="Open with a step whose run failed; approving retries it")
    snoozed: bool


class StepEdit(BaseModel):
    step: int = Field(ge=0)
    text: StepText


class ProposalApprove(BaseModel):
    edits: list[StepEdit] = Field(default_factory=list[StepEdit], max_length=20)


class ProposalsApprove(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=APPROVE_MANY_LIMIT)


class ApprovalOut(BaseModel):
    id: str
    proposal: ProposalOut | None = None
    error: str | None = Field(default=None, description="The refusal's error code")


class ProposalSnooze(BaseModel):
    until: datetime


class ProposalAnswer(BaseModel):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
