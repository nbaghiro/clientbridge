from fastapi import APIRouter

from clientbridge.core.deps import (
    CurrentPrincipal,
    CurrentUser,
    DbSession,
    FreshIdentity,
    GatewayDep,
    JobsDep,
)
from clientbridge.schemas.business import BusinessOut, BusinessSettingsUpdate, OnboardBody
from clientbridge.services.business import BusinessService, OnboardingService
from clientbridge.services.playbooks import start_playbooks

business_router = APIRouter(prefix="/business", tags=["business"])


@business_router.patch("", response_model=BusinessOut)
async def update_business(
    body: BusinessSettingsUpdate,
    principal: CurrentPrincipal,
    db: DbSession,
    gateway: GatewayDep,
    jobs: JobsDep,
) -> BusinessOut:
    business = await BusinessService(db, principal, gateway).update_settings(body)
    if body.assistant_enabled:
        await start_playbooks(db, jobs, business.id)
    return BusinessOut.model_validate(business)


onboarding_router = APIRouter(prefix="/onboarding", tags=["onboarding"])


@onboarding_router.post("", response_model=BusinessOut, status_code=201)
async def onboard(
    body: OnboardBody, user: CurrentUser, identity: FreshIdentity, db: DbSession
) -> BusinessOut:
    biz = await OnboardingService(db).onboard(user.id, body, email_verified=identity.email_verified)
    return BusinessOut.model_validate(biz)
