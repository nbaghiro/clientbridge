"""The database refuses values outside each column's vocabulary, and the API returns 422."""

import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.ids import new_id
from clientbridge.core.mirrors import Mirror, mirror_errors, mirrored
from clientbridge.models.assistant import Conversation, Proposal, ProposalStatus
from clientbridge.models.clients import Client
from tests.conftest import BIZ, OWNER_USER

REFUSED = [
    "UPDATE staff SET role = 'manager' WHERE id = 'st_diego'",
    "UPDATE staff SET status = 'gone' WHERE id = 'st_diego'",
    "UPDATE staff SET rate_type = 'weekly' WHERE id = 'st_diego'",
    "UPDATE staff SET rate_cents = 100 WHERE id = 'st_diego'",
    "UPDATE staff SET user_id = 'us_dev' WHERE id = 'st_diego'",
    "UPDATE clients SET status = 'lead' WHERE id = 'cl_amelie'",
    f"UPDATE businesses SET status = 'paused' WHERE id = '{BIZ}'",
    "UPDATE files SET parent_type = 'invoice' WHERE id = (SELECT min(id) FROM files)",
    "UPDATE files SET purpose = 'video' WHERE id = (SELECT min(id) FROM files)",
    "UPDATE notes SET parent_type = 'order' WHERE id = (SELECT min(id) FROM notes)",
    "UPDATE responses SET parent_type = 'order'",
    "UPDATE signatures SET parent_type = 'order'",
    "UPDATE items SET frequency = 'monthly' WHERE id = 'it_daycare'",
    "UPDATE recurrences SET frequency = 'weekly' WHERE id = 'sch_puppy'",
    "UPDATE payments SET method = 'eft' WHERE id = (SELECT min(id) FROM payments)",
    "UPDATE payments SET kind = 'refund' WHERE parent_payment_id IS NULL",
    "UPDATE payments SET order_id = (SELECT min(id) FROM orders) WHERE invoice_id IS NOT NULL",
    "UPDATE lines SET order_id = (SELECT min(id) FROM orders) WHERE invoice_id IS NOT NULL",
    "UPDATE lines SET invoice_id = NULL WHERE invoice_id IS NOT NULL",
    "UPDATE lines SET estimate_id = 'est_missing' WHERE invoice_id IS NOT NULL",
    "INSERT INTO proposals (id, business_id, status, steps)"
    f" VALUES ('prp_x', '{BIZ}', 'sent', '[]')",
    "INSERT INTO proposals (id, business_id, subject_type, subject_id, status, steps)"
    f" VALUES ('prp_x', '{BIZ}', 'order', 'ord_x', 'open', '[]')",
]


@pytest.mark.parametrize("statement", REFUSED)
async def test_database_refuses_values_outside_the_vocabulary(
    db: AsyncSession, statement: str
) -> None:
    with pytest.raises(IntegrityError):
        await db.execute(text(statement))
    await db.rollback()


async def test_a_client_field_the_api_does_not_take_is_422(as_owner: httpx.AsyncClient) -> None:
    for extra in ({"email": "lead@example.ca"}, {"status": "lead"}):
        res = await as_owner.post("/v1/clients", json={"name": "Lead", **extra})
        assert res.status_code == 422, extra
    ok = await as_owner.post("/v1/clients", json={"name": "Quiet"})
    assert ok.status_code == 201, ok.text


async def test_file_parent_outside_the_vocabulary_is_422(as_owner: httpx.AsyncClient) -> None:
    res = await as_owner.post("/v1/files", json={"parent_type": "invoice", "parent_id": "inv_1"})
    assert res.status_code == 422


def test_api_shapes_carry_their_model_column_types() -> None:
    assert len(mirrored()) > 50
    assert mirror_errors(mirrored()) == ()


def test_a_widened_or_misnamed_mirror_field_is_reported() -> None:
    class Drifted(Mirror):
        mirrors = Client
        derived = frozenset({"nickname"})

        status: str

    assert mirror_errors([Drifted]) == (
        "Drifted.nickname: derived but not a field named after a column",
        "Drifted.status: <class 'str'> is wider than Client.status",
    )


def _proposal(conversation_id: str | None = None, status: ProposalStatus = "open") -> Proposal:
    return Proposal(
        id=new_id("proposal"),
        business_id=BIZ,
        subject_type="invoice",
        subject_id="inv_x",
        conversation_id=conversation_id,
        status=status,
        steps=[],
    )


async def test_a_subject_has_one_open_playbook_proposal(db: AsyncSession) -> None:
    conversation = Conversation(id=new_id("conversation"), business_id=BIZ, user_id=OWNER_USER)
    db.add(conversation)
    await db.flush()
    db.add_all(
        [_proposal(), _proposal(status="dismissed"), _proposal(conversation_id=conversation.id)]
    )
    await db.flush()
    db.add(_proposal())
    with pytest.raises(IntegrityError):
        await db.flush()
    await db.rollback()


async def test_deleting_a_conversation_deletes_its_proposals(db: AsyncSession) -> None:
    conversation = Conversation(id=new_id("conversation"), business_id=BIZ, user_id=OWNER_USER)
    db.add(conversation)
    await db.flush()
    proposal = _proposal(conversation_id=conversation.id)
    db.add(proposal)
    await db.flush()
    await db.execute(text("DELETE FROM conversations WHERE id = :id"), {"id": conversation.id})
    left = await db.scalar(
        text("SELECT count(*) FROM proposals WHERE id = :id"), {"id": proposal.id}
    )
    assert left == 0
