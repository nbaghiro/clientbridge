from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.command import Command, run_command
from clientbridge.core.deps import Principal, assert_role, is_manager
from clientbridge.core.errors import Conflict, Forbidden, NotFound, Unprocessable
from clientbridge.core.ids import new_id
from clientbridge.core.scoping import scoped
from clientbridge.models.clients import Note, NoteParent, Subject
from clientbridge.models.scheduling import Booking
from clientbridge.schemas.notes import NoteCreate, NoteOut, NoteUpdate
from clientbridge.services.clients import load_client

MEMORY_CHARS = 300
MEMORY_LIMITS: dict[NoteParent, int] = {"business": 50, "user": 20}


def is_memory(parent_type: NoteParent) -> bool:
    return parent_type in MEMORY_LIMITS


def _checked_memory(body: str) -> None:
    if len(body) > MEMORY_CHARS:
        raise Unprocessable(
            f"a memory holds at most {MEMORY_CHARS} characters", code="memory_too_long"
        )


class NoteService:
    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id

    async def _parent(self, parent_type: NoteParent, parent_id: str) -> None:
        if parent_type == "business":
            if parent_id != self.biz:
                raise NotFound("business not found")
            self._manage_business_memories()
            return
        if parent_type == "user":
            # a personal memory is only ever its own person's
            if parent_id != self.principal.user_id:
                raise NotFound("user not found")
            return
        if parent_type == "client":
            await load_client(self.db, self.biz, parent_id)
            return
        model = Booking if parent_type == "booking" else Subject
        found = (
            await self.db.execute(
                scoped(model, self.biz, soft_delete=True).where(model.id == parent_id)
            )
        ).scalar_one_or_none()
        if found is None:
            raise NotFound(f"{parent_type} not found")

    async def _own(self, note_id: str) -> Note:
        note = (
            await self.db.execute(scoped(Note, self.biz).where(Note.id == note_id))
        ).scalar_one_or_none()
        if note is None or (
            note.parent_type == "user" and note.parent_id != self.principal.user_id
        ):
            raise NotFound("note not found")
        if note.parent_type == "business":
            self._manage_business_memories()
        elif note.parent_type != "user" and (
            not is_manager(self.principal.role) and note.created_by != self.principal.user_id
        ):
            raise Forbidden("staff can change only the notes they wrote")
        return note

    def _manage_business_memories(self) -> None:
        assert_role(
            self.principal,
            "owner",
            "admin",
            message="only an owner or admin can change what the assistant remembers",
        )

    async def _assert_room(self, parent_type: NoteParent, parent_id: str) -> None:
        """Refuses a memory past its limit; the lock keeps two at once from both fitting."""
        await self.db.execute(
            select(func.pg_advisory_xact_lock(func.hashtextextended(f"memory:{parent_id}", 0)))
        )
        held = await self.db.scalar(
            scoped(Note, self.biz)
            .with_only_columns(func.count())
            .where(Note.parent_type == parent_type, Note.parent_id == parent_id)
        )
        if (held or 0) >= MEMORY_LIMITS[parent_type]:
            raise Conflict(
                f"the assistant keeps at most {MEMORY_LIMITS[parent_type]} of these memories",
                code="memory_limit",
            )

    async def create(self, data: NoteCreate, idempotency_key: str | None = None) -> NoteOut:
        await self._parent(data.parent_type, data.parent_id)
        if is_memory(data.parent_type):
            _checked_memory(data.body.strip())

        async def run(cmd: Command) -> NoteOut:
            if is_memory(data.parent_type):
                await self._assert_room(data.parent_type, data.parent_id)
            note = Note(
                id=new_id("note"),
                business_id=self.biz,
                created_by=self.principal.user_id,
                parent_type=data.parent_type,
                parent_id=data.parent_id,
                body=data.body.strip(),
                pinned=data.pinned,
            )
            self.db.add(note)
            await self.db.flush()
            await self.db.refresh(note)
            cmd.record("note.create", entity_type="note", entity_id=note.id)
            return NoteOut.model_validate(note)

        return await run_command(
            self.db,
            self.principal,
            action="note.create",
            run=run,
            response_model=NoteOut,
            idempotency_key=idempotency_key,
            request=data,
        )

    async def update(self, note_id: str, data: NoteUpdate) -> Note:
        note = await self._own(note_id)
        if data.body is not None:
            if is_memory(note.parent_type):
                _checked_memory(data.body.strip())
            note.body = data.body.strip()
        if data.pinned is not None:
            note.pinned = data.pinned
        await self.db.flush()
        await self.db.refresh(note)
        await self.db.commit()
        return note

    async def delete(self, note_id: str) -> None:
        note = await self._own(note_id)
        await self.db.delete(note)
        await self.db.commit()
