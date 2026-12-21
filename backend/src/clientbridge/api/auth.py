from fastapi import APIRouter

from clientbridge.core.deps import CurrentIdentity, DbSession, FreshIdentity, FreshUser, IdentityDep
from clientbridge.schemas.auth import DevVerificationIn, MeOut
from clientbridge.services.assistant import offered_businesses
from clientbridge.services.auth import AuthService

router = APIRouter(prefix="/me", tags=["auth"])


@router.get("", response_model=MeOut)
async def me(user: FreshUser, identity: FreshIdentity, db: DbSession) -> MeOut:
    return MeOut(
        user_id=user.id,
        email=user.email,
        name=user.name,
        email_verified=identity.email_verified,
        second_factor=identity.second_factor,
        assistant_businesses=await offered_businesses(db, user.id),
    )


@router.post("/verification", status_code=204)
async def verify_with_dev_code(
    body: DevVerificationIn, identity: CurrentIdentity, identities: IdentityDep, db: DbSession
) -> None:
    await AuthService(db).verify_with_dev_code(identity, body.code, identities)
