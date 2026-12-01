from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from clientbridge.models.business import Plan, PlanStatus

PlanInterval = Literal["month", "year"]
PlanAccess = Literal["trial", "active", "past_due", "lapsed"]
PlanLapse = Literal["trial_ended", "payment_failed", "plan_ended"]


class PlanChoice(BaseModel):
    model_config = ConfigDict(extra="forbid")

    plan: Plan
    interval: PlanInterval


class PlanPriceOut(BaseModel):
    plan: Plan | None = Field(description="The tier, or none for the Premium seat item")
    interval: PlanInterval
    amount_cents: int


class PlanOut(BaseModel):
    access: PlanAccess = Field(description="What the business may do now: trial, active, ...")
    plan: Plan | None
    plan_status: PlanStatus
    trial_ends_at: datetime
    managed: bool = Field(description="Whether a Stripe subscription bills this business")
    interval: PlanInterval | None = None
    seats: int = Field(description="Billed seats now: active staff and unexpired invites")
    seat_cap: int | None = Field(description="Most members besides the owner; none on Premium")
    current_period_end: datetime | None = None
    ends_at: datetime | None = Field(
        default=None, description="When a cancelled plan stops, or stopped"
    )
    lapse: PlanLapse | None = Field(default=None, description="Why a lapsed business is paused")
    currency: str
    prices: list[PlanPriceOut]


class PlanLink(BaseModel):
    url: str
