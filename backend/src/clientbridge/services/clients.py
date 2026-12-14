from collections.abc import Sequence

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.command import Command, run_command
from clientbridge.core.db import Base
from clientbridge.core.deps import Principal, assert_role
from clientbridge.core.errors import Conflict, NotFound
from clientbridge.core.ids import new_id
from clientbridge.core.phones import e164, same_phone
from clientbridge.core.scoping import scoped, scoped_update
from clientbridge.integrations.stripe import PaymentGateway
from clientbridge.models.billing import Estimate, Invoice, Order
from clientbridge.models.catalog import GiftCard, Package, Subscription
from clientbridge.models.clients import Client, Consent, Note, Subject
from clientbridge.models.documents import FormResponse, Signature, VisitRecord
from clientbridge.models.ledger import Account
from clientbridge.models.messaging import Message, Thread
from clientbridge.models.payments import Payment, PaymentMethod, PaymentStatus
from clientbridge.models.reviews import ReviewRequest
from clientbridge.models.scheduling import Booking, Recurrence
from clientbridge.schemas.clients import (
    BulkResult,
    ClientCreate,
    ClientIds,
    ClientMerge,
    ClientOut,
    ClientTags,
    ClientUpdate,
)
from clientbridge.services.consents import set_marketing_consent
from clientbridge.services.payments import (
    end_memberships_at_period_end,
    keep_memberships,
    sync_customer,
)
from clientbridge.services.subjects import new_subject

MANAGERS = ("owner", "admin")
# a failed or canceled attempt moved no money, so it moves with a merge like any other row
MONEY_STATUSES: tuple[PaymentStatus, ...] = ("pending", "succeeded")

# Every table that points at a client, re-pointed when two records merge.
CLIENT_REFS: tuple[tuple[type[Base], str], ...] = (
    (Booking, "client_id"),
    (Recurrence, "client_id"),
    (Estimate, "client_id"),
    (Invoice, "client_id"),
    (Order, "client_id"),
    (Payment, "client_id"),
    (Subject, "client_id"),
    (ReviewRequest, "client_id"),
    (FormResponse, "client_id"),
    (VisitRecord, "client_id"),
    (Signature, "client_id"),
    (Package, "client_id"),
    (Subscription, "client_id"),
    (GiftCard, "purchaser_client_id"),
    (Consent, "client_id"),
)


def clean_tags(tags: Sequence[str]) -> list[str]:
    seen: list[str] = []
    for raw in tags:
        tag = " ".join(raw.split()).lower()
        if tag and tag not in seen:
            seen.append(tag)
    return seen


class ClientService:
    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id

    async def find(self, query: str | None, offset: int, limit: int) -> Sequence[Client]:
        """Clients that aren't archived, by name; every member reads the client book."""
        stmt = scoped(Client, self.biz, soft_delete=True).where(Client.archived_at.is_(None))
        if query:
            stmt = stmt.where(Client.name.icontains(query, autoescape=True))
        rows = await self.db.scalars(
            stmt.order_by(Client.name, Client.id).offset(offset).limit(limit)
        )
        return rows.all()

    async def _assert_phone_free(self, phone: str | None, client_id: str | None = None) -> None:
        """A number belongs to one live client per business, archived ones included."""
        if not phone:
            return
        holder = await self.db.scalar(
            scoped(Client, self.biz, soft_delete=True)
            .with_only_columns(Client.id)
            .where(same_phone(Client.phone, phone), Client.id != client_id)
            .limit(1)
        )
        if holder is not None:
            raise Conflict(
                "another client already has this phone number",
                code="phone_taken",
                detail={"client_id": holder},
            )

    async def create(self, data: ClientCreate, idempotency_key: str | None = None) -> ClientOut:
        async def run(cmd: Command) -> ClientOut:
            await self._assert_phone_free(data.phone)
            client_id = new_id("client")
            subject = (
                None
                if data.subject is None
                else await new_subject(
                    self.db, self.biz, client_id, data.subject.name, data.subject.attributes
                )
            )
            client = Client(
                id=client_id,
                business_id=self.biz,
                created_by=self.principal.user_id,
                name=data.name,
                phone=data.phone,
                tags=clean_tags(data.tags),
                custom_fields=data.custom_fields,
            )
            self.db.add(client)
            await self.db.flush()
            if subject is not None:
                self.db.add(subject)
            if data.marketing_consent:
                await set_marketing_consent(
                    self.db, self.biz, client.id, agreed=True, recorded_by=self.principal.user_id
                )
            await self.db.flush()
            await self.db.refresh(client)
            cmd.record("client.create", entity_type="client", entity_id=client.id)
            return ClientOut.model_validate(client)

        return await run_command(
            self.db,
            self.principal,
            action="client.create",
            run=run,
            response_model=ClientOut,
            idempotency_key=idempotency_key,
            request=data,
        )

    async def update(
        self,
        client_id: str,
        data: ClientUpdate,
        gateway: PaymentGateway,
        idempotency_key: str | None = None,
    ) -> ClientOut:
        async def run(cmd: Command) -> ClientOut:
            client = await load_client(self.db, self.biz, client_id)
            changes = data.model_dump(exclude_unset=True, exclude={"marketing_consent"})
            if "phone" in changes:
                await self._assert_phone_free(data.phone, client.id)
            if "tags" in changes:
                changes["tags"] = clean_tags(data.tags or [])
            for key, value in changes.items():
                setattr(client, key, value)
            if data.marketing_consent is not None:
                await set_marketing_consent(
                    self.db,
                    self.biz,
                    client.id,
                    agreed=data.marketing_consent,
                    recorded_by=self.principal.user_id,
                )
            await self.db.flush()
            await self.db.refresh(client)
            cmd.record("client.update", entity_type="client", entity_id=client.id)
            return ClientOut.model_validate(client)

        out = await run_command(
            self.db,
            self.principal,
            action="client.update",
            run=run,
            response_model=ClientOut,
            idempotency_key=idempotency_key,
            request={"client_id": client_id, "data": data},
        )
        if "name" in data.model_fields_set:
            await sync_customer(self.db, gateway, await load_client(self.db, self.biz, client_id))
        return out

    async def set_archived(
        self,
        client_id: str,
        *,
        archived: bool,
        gateway: PaymentGateway,
        idempotency_key: str | None,
    ) -> ClientOut:
        assert_role(self.principal, *MANAGERS, message="only owners and admins archive clients")
        client = await load_client(self.db, self.biz, client_id)

        async def run(cmd: Command) -> ClientOut:
            await hold_client(self.db, client.id)
            await self.db.refresh(client)
            if (client.archived_at is not None) != archived:
                client.status = "inactive" if archived else "active"
                client.archived_at = clock.now() if archived else None
                await self.db.flush()
                await self.db.refresh(client)
                action = "client.archive" if archived else "client.restore"
                cmd.record(action, entity_type="client", entity_id=client.id)
                if archived:
                    await end_memberships_at_period_end(
                        self.db, gateway, cmd, self.biz, [client.id]
                    )
                else:
                    await keep_memberships(self.db, gateway, cmd, self.biz, client.id)
            return ClientOut.model_validate(client)

        return await run_command(
            self.db,
            self.principal,
            action="client.archive" if archived else "client.restore",
            run=run,
            response_model=ClientOut,
            idempotency_key=idempotency_key,
            request={"client_id": client_id},
        )

    async def _many(self, ids: Sequence[str]) -> Sequence[Client]:
        rows = (
            (
                await self.db.execute(
                    scoped(Client, self.biz, soft_delete=True).where(Client.id.in_(ids))
                )
            )
            .scalars()
            .all()
        )
        if len(rows) != len(set(ids)):
            raise NotFound("client not found")
        return rows

    async def archive_many(
        self, data: ClientIds, gateway: PaymentGateway, idempotency_key: str | None
    ) -> BulkResult:
        assert_role(self.principal, *MANAGERS, message="only owners and admins archive clients")
        clients = await self._many(data.client_ids)

        async def run(cmd: Command) -> BulkResult:
            now = clock.now()
            await hold_clients(self.db, [client.id for client in clients])
            held = await self.db.scalars(
                scoped(Client, self.biz, soft_delete=True)
                .where(Client.id.in_([client.id for client in clients]))
                .execution_options(populate_existing=True)
            )
            for client in held.all():
                if client.archived_at is None:
                    client.status = "inactive"
                    client.archived_at = now
                    cmd.record("client.archive", entity_type="client", entity_id=client.id)
            await self.db.flush()
            await end_memberships_at_period_end(
                self.db, gateway, cmd, self.biz, [client.id for client in clients]
            )
            return BulkResult(count=len(clients))

        return await run_command(
            self.db,
            self.principal,
            action="client.archive_many",
            run=run,
            response_model=BulkResult,
            idempotency_key=idempotency_key,
            request=data,
        )

    async def tag_many(self, data: ClientTags, idempotency_key: str | None) -> BulkResult:
        clients = await self._many(data.client_ids)
        add = clean_tags([t for t, on in data.set.items() if on])
        drop = set(clean_tags([t for t, on in data.set.items() if not on]))

        async def run(cmd: Command) -> BulkResult:
            # held and read again, so a concurrent tag write or merge can't be overwritten
            await hold_clients(self.db, [client.id for client in clients])
            held = (
                await self.db.scalars(
                    scoped(Client, self.biz, soft_delete=True)
                    .where(Client.id.in_([client.id for client in clients]))
                    .execution_options(populate_existing=True)
                )
            ).all()
            if len(held) != len(clients):
                raise NotFound("client not found")
            for client in held:
                tags = [t for t in client.tags if t not in drop]
                client.tags = tags + [t for t in add if t not in tags]
                cmd.record(
                    "client.tags",
                    entity_type="client",
                    entity_id=client.id,
                    changes={"add": add, "remove": sorted(drop)},
                )
            await self.db.flush()
            return BulkResult(count=len(clients))

        return await run_command(
            self.db,
            self.principal,
            action="client.tags",
            run=run,
            response_model=BulkResult,
            idempotency_key=idempotency_key,
            request=data,
        )

    async def merge(
        self, client_id: str, data: ClientMerge, idempotency_key: str | None
    ) -> ClientOut:
        assert_role(self.principal, *MANAGERS, message="only owners and admins merge clients")
        if data.from_client_id == client_id:
            raise Conflict("a client can't be merged into itself")

        async def run(cmd: Command) -> ClientOut:
            await hold_clients(self.db, (client_id, data.from_client_id))
            locked = list(
                await self.db.scalars(
                    scoped(Client, self.biz, soft_delete=True)
                    .where(Client.id.in_((client_id, data.from_client_id)))
                    .order_by(Client.id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            )
            by_id = {client.id: client for client in locked}
            if client_id not in by_id or data.from_client_id not in by_id:
                raise NotFound("client not found")
            kept, gone = by_id[client_id], by_id[data.from_client_id]
            await self._assert_mergeable(gone)
            # the merged record lets go of its number before the kept one can take it
            gone.deleted_at = clock.now()
            gone.custom_fields = {**gone.custom_fields, "merged_into": kept.id}
            await self.db.flush()
            for field in ("name", "phone"):
                if data.fields.get(field) == "other" or getattr(kept, field) in (None, ""):
                    setattr(kept, field, getattr(gone, field))
            kept.tags = kept.tags + [t for t in gone.tags if t not in kept.tags]
            for model, column in CLIENT_REFS:
                await self.db.execute(
                    scoped_update(model, self.biz)
                    .where(getattr(model, column) == gone.id)
                    .values({column: kept.id})
                )
            await self._merge_threads(kept.id, gone.id)
            await self.db.execute(
                scoped_update(Note, self.biz)
                .where(Note.parent_type == "client", Note.parent_id == gone.id)
                .values(parent_id=kept.id)
            )
            await self.db.flush()
            await self.db.refresh(kept)
            cmd.record(
                "client.merge",
                entity_type="client",
                entity_id=kept.id,
                changes={"from": gone.id, "fields": dict(data.fields)},
            )
            return ClientOut.model_validate(kept)

        return await run_command(
            self.db,
            self.principal,
            action="client.merge",
            run=run,
            response_model=ClientOut,
            idempotency_key=idempotency_key,
            request={"client_id": client_id, "data": data},
        )

    async def _assert_mergeable(self, gone: Client) -> None:
        pending = await self.db.scalar(
            scoped(Payment, self.biz)
            .with_only_columns(Payment.id)
            .where(Payment.client_id == gone.id, Payment.status.in_(MONEY_STATUSES))
            .limit(1)
        )
        if pending is not None:
            raise Conflict(
                "the other record has a payment in progress or payment history",
                code="merge_has_payments",
            )
        money = await self.db.scalar(
            select(func.count()).select_from(
                scoped(Account, self.biz)
                .where(Account.owner_type == "client", Account.owner_id == gone.id)
                .subquery()
            )
        )
        if money:
            raise Conflict(
                "the other record has payment history, so it can't be merged yet",
                code="merge_has_payments",
            )
        methods = await self.db.scalar(
            select(func.count()).select_from(
                scoped(PaymentMethod, self.biz).where(PaymentMethod.client_id == gone.id).subquery()
            )
        )
        if methods:
            raise Conflict(
                "the other record has a saved payment method, so it can't be merged",
                code="merge_has_payment_method",
            )

    async def _merge_threads(self, kept_id: str, gone_id: str) -> None:
        rows = await self.db.execute(
            scoped(Thread, self.biz).where(Thread.client_id.in_([kept_id, gone_id]))
        )
        threads = {thread.client_id: thread for thread in rows.scalars().all()}
        gone, kept = threads.get(gone_id), threads.get(kept_id)
        if gone is None:
            return
        if kept is None:
            gone.client_id = kept_id
            return
        await self.db.execute(
            scoped_update(Message, self.biz)
            .where(Message.thread_id == gone.id)
            .values(thread_id=kept.id)
        )
        # devices offer older messages only for a thread that began before their history
        kept.created_at = min(kept.created_at, gone.created_at)
        await self.db.flush()
        await self.db.delete(gone)


async def hold_client(db: AsyncSession, client_id: str, *, shared: bool = False) -> None:
    """Archive and restore take a client alone; new work shares it, so neither lands mid-way."""
    lock = func.pg_advisory_xact_lock_shared if shared else func.pg_advisory_xact_lock
    await db.execute(select(lock(func.hashtextextended(f"client:{client_id}", 0))))


async def hold_clients(db: AsyncSession, client_ids: Sequence[str]) -> None:
    """Take several clients alone in one round trip, in id order so two writers can't deadlock."""
    held = (
        func.unnest(array(sorted(set(client_ids))))
        .table_valued("id", with_ordinality="n")
        .render_derived()
    )
    await db.execute(
        select(
            func.pg_advisory_xact_lock(func.hashtextextended(func.concat("client:", held.c.id), 0))
        )
        .select_from(held)
        .order_by(held.c.n)
    )


async def assert_client_active(db: AsyncSession, client: Client) -> None:
    """New work needs a live record, read after any archive in flight has committed."""
    await hold_client(db, client.id, shared=True)
    status = await db.scalar(
        scoped(Client, client.business_id, soft_delete=True)
        .with_only_columns(Client.status)
        .where(Client.id == client.id)
    )
    if status is None:
        raise NotFound("client not found")
    if status != "active":
        raise Conflict("restore this client before starting new work", code="client_archived")


async def welcome_back(db: AsyncSession, cmd: Command, client: Client) -> None:
    """A client who books or orders on their own is active again; only a manager resumes billing."""
    await hold_client(db, client.id)
    await db.refresh(client)
    if client.archived_at is None:
        return
    client.status = "active"
    client.archived_at = None
    await db.flush()
    cmd.record("client.restore", entity_type="client", entity_id=client.id)


async def load_client(db: AsyncSession, biz: str, client_id: str) -> Client:
    """Load a client by id, soft-deleted included, else NotFound."""
    row = (
        await db.execute(scoped(Client, biz, soft_delete=True).where(Client.id == client_id))
    ).scalar_one_or_none()
    if row is None:
        raise NotFound("client not found")
    return row


async def find_or_create_by_contact(
    db: AsyncSession,
    business_id: str,
    *,
    name: str,
    phone: str | None,
    source: str,
) -> Client:
    """Match the client on the phone, else create one tagged with its source."""
    phone = e164(phone) if phone else None
    if phone:
        await db.execute(
            select(
                func.pg_advisory_xact_lock(
                    func.hashtextextended(f"contact:{business_id}:{phone}", 0)
                )
            )
        )
        existing = await db.scalar(
            scoped(Client, business_id, soft_delete=True)
            .where(same_phone(Client.phone, phone))
            .limit(1)
        )
        if existing is not None:
            return existing
    client = Client(
        id=new_id("client"),
        business_id=business_id,
        name=name,
        phone=phone,
        tags=[],
        status="active",
        custom_fields={"source": source},
    )
    db.add(client)
    await db.flush()
    return client
