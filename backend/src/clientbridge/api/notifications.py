from fastapi import APIRouter

from clientbridge.core.deps import CurrentPrincipal, CurrentUserId, DbSession
from clientbridge.schemas.notifications import (
    DeviceOut,
    DeviceRegister,
    DevicesForget,
    DeviceUnregister,
    NotificationReadIn,
    NotificationReadOut,
)
from clientbridge.services.notifications import (
    DeviceService,
    NotificationReadService,
    forget_devices,
)

router = APIRouter(prefix="/devices", tags=["devices"])
read_router = APIRouter(prefix="/notifications", tags=["notifications"])


@router.post("/register", response_model=DeviceOut)
async def register(body: DeviceRegister, principal: CurrentPrincipal, db: DbSession) -> DeviceOut:
    await DeviceService(db, principal).register(body.token, body.platform)
    return DeviceOut(registered=True)


@router.post("/unregister", response_model=DeviceOut)
async def unregister(
    body: DeviceUnregister, principal: CurrentPrincipal, db: DbSession
) -> DeviceOut:
    await DeviceService(db, principal).unregister(body.token)
    return DeviceOut(registered=False)


@router.post("/forget", response_model=DeviceOut)
async def forget(body: DevicesForget, user_id: CurrentUserId, db: DbSession) -> DeviceOut:
    await forget_devices(db, user_id, body.keep)
    return DeviceOut(registered=body.keep is not None)


@read_router.post("/read", response_model=NotificationReadOut)
async def mark_read(
    body: NotificationReadIn, principal: CurrentPrincipal, db: DbSession
) -> NotificationReadOut:
    await NotificationReadService(db, principal).mark(body.read_ids, body.seen_at)
    return NotificationReadOut(saved=True)
