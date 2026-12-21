"""cb0046 adds the assistant's switch, conversations, proposals and memories, and removes them."""

import os
import secrets
import subprocess
import sys

from e2e.database import admin, on
from scripts.db_access import ADMIN_URL, quote
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from clientbridge.core.config import get_settings


def _run(env: dict[str, str], *args: str) -> None:
    subprocess.run([sys.executable, "-m", *args], env=env, check=True, stdout=sys.stderr)


def _note(id_: str, parent_type: str, parent_id: str) -> str:
    return (
        "INSERT INTO notes (id, business_id, parent_type, parent_id, body, pinned)"
        f" VALUES ('{id_}', 'bz_a', '{parent_type}', '{parent_id}', 'Body', false)"
    )


async def test_cb0046_adds_the_assistant_and_its_downgrade_removes_only_its_data() -> None:
    settings = get_settings()
    database = f"clientbridge_migration_{secrets.token_hex(4)}"
    url = on(settings.migration_database_url, database)
    env = os.environ | {
        "ADMIN_DATABASE_URL": on(ADMIN_URL, database),
        "MIGRATION_DATABASE_URL": url,
        "DATABASE_URL": on(settings.database_url, database),
    }
    await admin(f"CREATE DATABASE {quote(database)}")
    engine = create_async_engine(url)
    try:
        _run(env, "scripts.db_access", "roles")
        _run(env, "alembic", "upgrade", "cb0045")
        async with engine.begin() as conn:
            for statement in (
                "INSERT INTO businesses (id, name, slug, timezone, tax_registered, brand,"
                " stripe_charges_enabled, stripe_payouts_enabled, stripe_requirements,"
                " status, trial_ends_at) VALUES ('bz_a', 'A', 'a', 'America/Vancouver',"
                " true, '{}', false, false, '{}', 'active', now())",
                "INSERT INTO users (id, identity_id, email)"
                " VALUES ('us_a', gen_random_uuid(), 'a@test.ca')",
                _note("nt_client", "client", "cl_a"),
            ):
                await conn.execute(text(statement))
        _run(env, "alembic", "upgrade", "cb0046")
        async with engine.begin() as conn:
            enabled = await conn.scalar(text("SELECT assistant_enabled FROM businesses"))
            assert enabled is False
            for statement in (
                _note("nt_business", "business", "bz_a"),
                _note("nt_user", "user", "us_a"),
                "INSERT INTO conversations (id, business_id, user_id)"
                " VALUES ('cnv_a', 'bz_a', 'us_a')",
                "INSERT INTO proposals (id, business_id, conversation_id, status, steps)"
                " VALUES ('prp_a', 'bz_a', 'cnv_a', 'open', '[]')",
            ):
                await conn.execute(text(statement))
            turns = await conn.scalar(text("SELECT turns FROM conversations"))
            assert turns == []
        _run(env, "alembic", "downgrade", "cb0045")
        async with engine.begin() as conn:
            notes = await conn.scalars(text("SELECT id FROM notes"))
            assert list(notes) == ["nt_client"]
            tables = await conn.execute(
                text("SELECT to_regclass('conversations'), to_regclass('proposals')")
            )
            assert tuple(tables.one()) == (None, None)
            column = await conn.scalar(
                text(
                    "SELECT count(*) FROM information_schema.columns"
                    " WHERE table_name = 'businesses' AND column_name = 'assistant_enabled'"
                )
            )
            assert column == 0
            refused = await conn.scalar(
                text(
                    "SELECT pg_get_constraintdef(oid) FROM pg_constraint"
                    " WHERE conname = 'ck_notes_parent_type'"
                )
            )
            assert refused is not None and "'user'" not in refused
    finally:
        await engine.dispose()
        await admin(f"DROP DATABASE IF EXISTS {quote(database)} WITH (FORCE)")
