from typing import Annotated

from pydantic import AwareDatetime, BaseModel, Field

from clientbridge.core.mirrors import Mirror
from clientbridge.models.platform import Device, DevicePlatform, NotificationRead

# more than a week of a busy team's bell, the most it lists
READ_KEPT = 200


class DeviceRegister(Mirror):
    mirrors = Device

    token: str
    platform: DevicePlatform


class DeviceUnregister(Mirror):
    mirrors = Device

    token: str


class DevicesForget(BaseModel):
    keep: str | None = Field(default=None, min_length=1, max_length=255)


class DeviceOut(BaseModel):
    registered: bool


class NotificationReadIn(Mirror):
    mirrors = NotificationRead
    derived = frozenset({"seen_at"})

    read_ids: list[Annotated[str, Field(min_length=1, max_length=120)]] = Field(
        default=[], max_length=READ_KEPT
    )
    seen_at: AwareDatetime | None = None


class NotificationReadOut(BaseModel):
    saved: bool
