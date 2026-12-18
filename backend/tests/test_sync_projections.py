"""Replication is a reviewed column allowlist, independent of model expansion."""

import json
import re
from pathlib import Path
from typing import get_args

import pytest
from scripts.db_access import logins
from scripts.gen_sync_schema import (
    SYNC_STREAMS,
    StreamFilters,
    filter_columns,
    gen_table,
    published_columns,
    stream_columns,
    stream_filters,
    stream_statements,
    synced_columns,
)
from sqlalchemy import Column, MetaData, String, text
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.db import Base
from clientbridge.core.deps import is_manager
from clientbridge.models.business import StaffRole


def test_sensitive_server_fields_are_not_projected() -> None:
    projections = synced_columns()
    denied = {
        "staff": {"invite_token"},
        "clients": {"stripe_customer_id"},
        "items": {"stripe_price_id"},
        "files": {"s3_key"},
        "bookings": {"manage_token"},
        "orders": {"status_token", "receipt_token"},
        "payments": {"provider_ref"},
        "payment_methods": {"provider_ref"},
        "subscriptions": {"provider_ref"},
        "messages": {"provider_ref"},
        "responses": {"token"},
    }
    for table, columns in denied.items():
        assert columns.isdisjoint(projections[table]), table
    assert {
        "sessions",
        "tokens",
        "sync_receipts",
        "commands",
        "visit_records",
        "conversations",
    }.isdisjoint(projections)
    assert sorted(projections["users"]) == ["id", "name"]


def test_new_model_column_is_excluded_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    metadata = MetaData()
    for table in Base.metadata.tables.values():
        table.to_metadata(metadata)
    metadata.tables["clients"].append_column(Column("unreviewed_secret", String))
    monkeypatch.setattr(Base, "metadata", metadata)
    projection = synced_columns()["clients"]
    assert "unreviewed_secret" not in projection
    assert "unreviewed_secret" not in gen_table("clients", projection)


@pytest.mark.parametrize("projection", ["*", "id, unknown_secret", "id, name AS label"])
def test_unsupported_projections_fail_closed(projection: str) -> None:
    with pytest.raises(ValueError):
        synced_columns(f"  team:\n    queries:\n      - SELECT {projection} FROM clients")


def test_stream_cte_columns_are_not_replica_columns() -> None:
    rules = """
streams:
  team:
    with:
      member: SELECT invite_token FROM staff WHERE user_id = auth.user_id()
    queries:
      - SELECT id, title FROM staff WHERE business_id IN member
      - SELECT id, rate_cents FROM staff WHERE business_id IN member
"""
    assert synced_columns(rules) == {"staff": ["id", "title", "rate_cents"]}


def test_required_share_capabilities_remain_available() -> None:
    projections = synced_columns()
    for table, column in (
        ("invoices", "pay_token"),
        ("estimates", "view_token"),
        ("signatures", "token"),
    ):
        assert column in projections[table]


SNAPSHOT = Path(__file__).parent / "fixtures" / "sync_projections.json"
# what owner and admin may read and nobody else: pay, tax registration and billing contacts
OWNER_ONLY = {
    "gift_cards": {"code"},
    "staff": {"payee", "rate_type", "rate_bps", "rate_cents", "retail_rate_bps"},
    "businesses": {
        "gst_hst_number",
        "qst_number",
        "pst_number",
        "billing_email",
        "review_requests_enabled",
    },
}
LIMITED_STREAMS = (
    "business_shared",
    "staff_limited",
    "staff_self",
    "user_self",
    "history_shared",
    "history_self",
)


def projection_errors(
    streams: dict[str, dict[str, list[str]]], filters: dict[str, StreamFilters] | None = None
) -> list[str]:
    snapshot = json.loads(SNAPSHOT.read_text())
    reviewed = snapshot["projections"]
    errors: list[str] = []
    for stream in sorted(streams.keys() | reviewed.keys()):
        tables = streams.get(stream, {})
        approved = reviewed.get(stream, {})
        for table in sorted(tables.keys() | approved.keys()):
            for column in sorted(set(tables.get(table, [])) - set(approved.get(table, []))):
                errors.append(f"{stream}.{table}.{column} is not in the reviewed snapshot")
            for column in sorted(set(approved.get(table, [])) - set(tables.get(table, []))):
                errors.append(f"{stream}.{table}.{column} was removed; update the snapshot")
    for stream in LIMITED_STREAMS:
        for table, columns in OWNER_ONLY.items():
            for column in sorted(columns & set(streams.get(stream, {}).get(table, []))):
                errors.append(f"{stream}.{table}.{column} reaches members who are not owner/admin")
    current = stream_filters() if filters is None else filters
    for stream in sorted(current.keys() | snapshot["filters"].keys()):
        for part in ("with", "where"):
            found = current.get(stream, {}).get(part, {})
            approved = snapshot["filters"].get(stream, {}).get(part, {})
            for name in sorted(found.keys() | approved.keys()):
                if found.get(name) != approved.get(name):
                    errors.append(f"{stream} {part} {name} differs from the reviewed snapshot")
    return errors


def test_projections_match_the_reviewed_snapshot() -> None:
    assert projection_errors(stream_columns()) == []


def test_an_over_broad_rule_change_is_reported() -> None:
    rules = SYNC_STREAMS.read_text().replace(
        "SELECT id, hours_revision, business_id, user_id, role,",
        "SELECT id, hours_revision, rate_cents, business_id, user_id, role,",
        1,
    )
    assert rules != SYNC_STREAMS.read_text()
    assert projection_errors(stream_columns(rules)) == [
        "staff_limited.staff.rate_cents is not in the reviewed snapshot",
        "staff_limited.staff.rate_cents reaches members who are not owner/admin",
    ]


def test_every_member_syncs_the_letterhead_address() -> None:
    letterhead = {"unit", "street_number", "street_name", "city", "province", "postal_code"}
    streams = stream_columns()
    for stream in ("staff_limited", "business_full"):
        assert letterhead | {"legal_phone"} <= set(streams[stream]["businesses"]), stream


def test_a_loosened_filter_is_reported() -> None:
    rules = SYNC_STREAMS.read_text().replace(
        "FROM staff WHERE user_id = auth.user_id() AND status = 'active'",
        "FROM staff WHERE user_id = auth.user_id()",
        1,
    )
    assert rules != SYNC_STREAMS.read_text()
    assert projection_errors(stream_columns(rules), stream_filters(rules)) == [
        "business_shared with member differs from the reviewed snapshot"
    ]


def test_replication_carries_only_device_columns_and_what_the_filters_read() -> None:
    projected = synced_columns()
    published = published_columns()
    assert published.keys() == projected.keys() | filter_columns().keys()
    assert all(
        set(columns) <= set(projected.get(table, [])) for table, columns in published.items()
    )


def test_an_unknown_filter_column_fails_closed() -> None:
    rules = """
streams:
  team:
    with:
      member: SELECT business_id FROM staff WHERE user_id = auth.user_id() AND secret = 'x'
    queries:
      - SELECT id, title FROM staff WHERE business_id IN member
"""
    with pytest.raises(ValueError, match=r"staff\.secret"):
        filter_columns(rules)


async def test_the_publication_carries_exactly_the_published_columns(db: AsyncSession) -> None:
    rows = await db.execute(
        text("SELECT tablename, attnames FROM pg_publication_tables WHERE pubname = 'powersync'")
    )
    live = {str(row.tablename): sorted(row.attnames) for row in rows}
    assert live == {table: sorted(columns) for table, columns in published_columns().items()}


async def test_visit_records_never_reach_the_replication_service(db: AsyncSession) -> None:
    published = await db.scalar(
        text(
            "SELECT count(*) FROM pg_publication_tables"
            " WHERE pubname = 'powersync' AND tablename = 'visit_records'"
        )
    )
    readable = await db.scalar(
        text("SELECT has_table_privilege(:role, 'visit_records', 'SELECT')"),
        {"role": logins().source.role},
    )
    assert (published, readable) == (0, False)
    assert "visit_records" not in published_columns()


def test_role_checks_name_every_role_they_admit() -> None:
    roles = set(get_args(StaffRole))
    managers = {role for role in roles if is_manager(role)}
    admitted: dict[str, set[str]] = {}
    for name, stream in stream_statements().items():
        for sql in stream.ctes.values():
            assert re.search(r"\brole\s*(!=|<>|NOT\b)", sql) is None, sql
            named = set(re.findall(r"\brole = '(\w+)'", sql))
            if named:
                admitted[name] = named
    assert admitted == {
        "staff_limited": roles - managers,
        "business_full": managers,
        "history_full": managers,
    }


def test_a_removed_subject_reaches_devices_without_its_details() -> None:
    removed = [
        sql
        for stream in stream_statements().values()
        for sql in stream.queries
        if re.search(r"\bFROM subjects\b", sql) and "deleted_at IS NULL" not in sql
    ]
    assert removed, "no stream sends removed subjects"
    for sql in removed:
        assert "deleted_at IS NOT NULL" in sql and "attributes" not in sql, sql


def _filters_of(table: str) -> dict[str, list[str]]:
    return {
        name: filters["where"][table]
        for name, filters in stream_filters().items()
        if table in filters["where"]
    }


def test_a_personal_memory_reaches_only_its_person() -> None:
    assert _filters_of("notes") == {
        "business_shared": ["business_id IN member AND parent_type != 'user'"],
        "user_self": [
            "business_id IN member AND parent_type = 'user' AND parent_id = auth.user_id()"
        ],
    }


def test_only_playbook_proposals_sync_and_only_to_owners_and_admins() -> None:
    found = _filters_of("proposals")
    assert sorted(found) == ["business_full", "history_full"]
    for clauses in found.values():
        assert all("business_id IN managed AND conversation_id IS NULL" in c for c in clauses)
