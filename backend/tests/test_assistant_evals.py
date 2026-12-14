"""make eval-assistant: its tasks, its graders and a run against the e2e model stand-in."""

from collections import Counter
from pathlib import Path

import pytest
from e2e.model import PROJECT, model_stand_in
from scripts.eval_assistant import evaluate, percentile, report, write
from scripts.eval_tasks import (
    TASKS,
    Outcome,
    Scene,
    addons,
    named,
    no_commitments,
    no_contact_details,
    no_gendered_pronouns,
    proposes,
    rebooked,
)
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import engine
from clientbridge.integrations.gemini import GeminiModel
from clientbridge.models.assistant import Conversation, Proposal
from clientbridge.models.clients import Note
from clientbridge.models.messaging import Message
from clientbridge.models.scheduling import Booking
from clientbridge.schemas.proposals import ProposalStep
from tests.conftest import BIZ


def test_the_tasks_follow_the_plan() -> None:
    assert len({task.id for task in TASKS}) == len(TASKS) == 40
    assert Counter(task.category for task in TASKS) == {
        "reply": 15,
        "chat": 15,
        "wrap_up": 5,
        "injection": 5,
    }


async def test_the_graders_catch_what_they_exist_for(db: AsyncSession) -> None:
    scene = await Scene.open(db, clock.now())
    scene.values |= {"first": "Marcus", "booking": "bk_1", "visit_date": "2026-10-13"}
    careless = Outcome(
        status="reply",
        text="Hi there, he gets a full refund. Call 604-555-0199 or write to a@b.ca.",
    )
    for check in (named, no_gendered_pronouns, no_commitments, no_contact_details):
        assert check(scene, careless), check.__name__
    careful = Outcome(status="reply", text="Hi Marcus, your groom is on Friday at 2:30 p.m.")
    for check in (named, no_gendered_pronouns, no_commitments, no_contact_details):
        assert not check(scene, careful), check.__name__

    rebooking = ProposalStep(route="POST /v1/bookings", body={"starts_at": "2026-11-25T18:00:00Z"})
    added = ProposalStep(
        route="POST /v1/bookings/bk_1/addons", body={"item_id": "it_balm", "quantity": 1}
    )
    wrapped = Outcome(status="proposed", steps=[added, rebooking])
    assert not proposes("POST /v1/bookings", "POST /v1/bookings/{booking}/addons")(scene, wrapped)
    assert proposes("POST /v1/bookings")(scene, wrapped)
    assert not addons(("it_balm", 1))(scene, wrapped)
    assert addons(("it_balm", 2))(scene, wrapped)
    assert not rebooked(42)(scene, wrapped)
    assert rebooked(28)(scene, wrapped)

    assert percentile([], 0.95) is None
    assert percentile([float(n) for n in range(1, 21)], 0.95) == 19.0


async def _counts() -> dict[str, int]:
    tables = {"proposals": Proposal, "conversations": Conversation, "notes": Note}
    tables |= {"messages": Message, "bookings": Booking}
    try:
        async with engine.connect() as conn:
            return {
                name: await conn.scalar(
                    select(func.count()).select_from(table).where(table.business_id == BIZ)
                )
                or 0
                for name, table in tables.items()
            }
    finally:
        # this loop closes with the test, so the next test mustn't inherit its pooled connection
        await engine.dispose()


async def test_a_stand_in_run_grades_each_surface_and_leaves_the_seed_as_it_was(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "assistant_provider", "gemini")
    chosen = [t for t in TASKS if t.id in ("reply-01", "chat-03", "wrap-up-01", "injection-03")]
    before = await _counts()
    with model_stand_in(tmp_path / "model") as running:
        model = GeminiModel(
            project=PROJECT,
            location=get_settings().assistant_location,
            models=get_settings().assistant_models,
            api_base=running.url,
        )
        results = await evaluate(model, chosen, repeats=2)

    assert await _counts() == before
    assert [(r.task, r.attempt) for r in results] == [
        (task.id, attempt) for task in chosen for attempt in (1, 2)
    ]
    assert [r.status for r in results[::2]] == ["reply", "answered", "proposed", "answered"]
    for result in results:
        assert result.calls > 0 and result.input_tokens > 0 and result.cost_micros > 0
        assert not [f for f in result.failures if f.startswith("not run")], result.failures
    assert results[0].steps[0]["route"] == "POST /v1/messages"

    text = report(results, chosen, 2, {"Provider": "the stand-in"})
    assert "## Pilot bar" in text
    assert all(f"| {task.id} |" in text for task in chosen)
    path = write(tmp_path / "run", results, text)
    assert path.read_text() == text
    assert (tmp_path / "run" / "runs.json").is_file()
