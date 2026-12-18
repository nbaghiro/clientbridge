import argparse
import fcntl
import io
import json
import logging
import os
import re
import select as readiness
import signal
import socket
import subprocess
import sys
import threading
import time
import zipfile
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import IO, cast
from urllib.parse import urlsplit
from uuid import UUID

import httpx
import pytest
import stripe
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from e2e import (
    builds,
    native,
    snapshot,
    stripe_clients,
    stripe_plan,
    stripe_pool,
    stripe_recovery,
    stripe_relay,
    stripe_shapes,
    tier,
)
from e2e import relay as tier_relay
from e2e import runner as functional
from e2e import shards as sharding
from e2e import stack as run_stack
from e2e import stripe as stripe_lane
from e2e.model import PROJECT as MODEL_PROJECT
from e2e.namespace import Renamer
from e2e.results import (
    BROWSER_CASES,
    CASES,
    REQUIRED_CASES,
    SYNC_CASES,
    WEBKIT_EXCLUDED,
    WEBKIT_EXCLUDED_TAG,
    Attempt,
    Report,
    Spec,
    Suite,
    browser_cases,
    merged,
    validate_native_evidence,
)
from e2e.results import Test as FunctionalTest
from e2e.stack import environment, stop
from e2e.stripe_recovery import Fixture, Manifest, recover
from e2e.stripe_worker import LANE_WORKER
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import (
    ARRAY,
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    String,
    Table,
    UniqueConstraint,
    text,
)
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Receive, Scope, Send

from clientbridge.core import ids
from clientbridge.core.config import Environment
from clientbridge.core.cors import SplitCors
from clientbridge.core.deployment import SESSION_COOKIE, public_urls
from clientbridge.core.ids import new_id
from clientbridge.core.logs import JsonFormatter, configure_logging
from clientbridge.integrations.gemini import GeminiModel
from clientbridge.integrations.llm import Generation, Text, Turn
from clientbridge.integrations.resend import Email
from clientbridge.integrations.stripe import get_payment_gateway
from clientbridge.main import app
from clientbridge.models.clients import Client
from tests.conftest import Factory, FakeEmailSender
from tests.helpers import EnvSettings

MARKER = "cl_isolation_marker"
PEM = (
    rsa.generate_private_key(public_exponent=65537, key_size=2048)
    .private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    .decode()
)


async def test_isolation_writes_marker(db: AsyncSession) -> None:
    db.add(Client(id=MARKER, business_id="bz_birchbark", name="marker", tags=[], custom_fields={}))
    await db.flush()
    n = (
        await db.execute(text("SELECT count(*) FROM clients WHERE id = :i"), {"i": MARKER})
    ).scalar()
    assert n == 1


async def test_isolation_marker_rolled_back(db: AsyncSession) -> None:
    # the marker written by the previous test must be gone — proving each test rolls back
    n = (
        await db.execute(text("SELECT count(*) FROM clients WHERE id = :i"), {"i": MARKER})
    ).scalar()
    assert n == 0


async def test_factory_builds_scoped_rows(db: AsyncSession, factory: Factory) -> None:
    biz = await factory.business(province="ON")
    user = await factory.user()
    staff = await factory.staff(business=biz, user=user, role="admin")
    client = await factory.client(business=biz)
    assert biz.province == "ON"
    assert staff.business_id == biz.id
    assert staff.role == "admin"
    assert client.business_id == biz.id
    name = (
        await db.execute(text("SELECT name FROM clients WHERE id = :i"), {"i": client.id})
    ).scalar()
    assert name == "Test Client"


async def test_auth_clients_resolve_principal(
    as_owner: httpx.AsyncClient, as_staff: httpx.AsyncClient
) -> None:
    for client in (as_owner, as_staff):
        res = await client.get("/v1/staff/team")
        assert res.status_code == 200
        assert len(res.json()["members"]) > 0


async def test_unauth_rejected(unauth: httpx.AsyncClient) -> None:
    res = await unauth.get("/v1/staff/team")
    assert res.status_code == 401


async def test_fake_email_records(email: FakeEmailSender) -> None:
    ref = await email.send(Email(to="a@b.ca", subject="hi", body="x"))
    assert ref == "email_fake1"
    assert len(email.sent) == 1
    assert email.sent[0].to == "a@b.ca"


client = TestClient(app)


def _deploy(monkeypatch: pytest.MonkeyPatch, env: Environment, base_domain: str) -> None:
    """The environment a deployed pod boots with: the base domain and secrets, no URLs."""
    for name in (*public_urls(base_domain), "auth_session_cookie", "auth_internal_url"):
        monkeypatch.delenv(name.upper(), raising=False)
    values = {
        "ENV": env,
        "BASE_DOMAIN": base_domain,
        "DATABASE_URL": "postgresql+asyncpg://clientbridge_api:secret@127.0.0.1:5432/clientbridge",
        "REDIS_URL": "redis://redis:6379/0",
        "S3_ENDPOINT": "https://storage.googleapis.com",
        "S3_BUCKET": f"clientbridge-{env}",
        "S3_ACCESS_KEY": "GOOG1EXAMPLE",
        "S3_SECRET_KEY": "hmac-secret",
        "S3_REGION": "us-east1",
        "STRIPE_SECRET_KEY": "sk_live_x" if env == "prod" else "sk_test_x",
        "STRIPE_WEBHOOK_SECRET": "whsec_connect",
        "STRIPE_THIN_WEBHOOK_SECRET": "whsec_thin",
        "STRIPE_PLATFORM_WEBHOOK_SECRET": "whsec_platform",
        "STRIPE_PORTAL_CONFIGURATION": "bpc_x",
        "TWILIO_AUTH_TOKEN": "twilio-token",
        "RESEND_API_KEY": "re_x",
        "RESEND_WEBHOOK_SECRET": "whsec_dGVzdHNlY3JldA==",
        "EMAIL_FROM": f"Clientbridge <hello@{base_domain}>",
        "JWT_SECRET": "private-test-secret",
        "AUTH_ADMIN_URL": "http://auth-admin:4434",
        "AUTH_EMAIL_HOOK_SECRET": "courier-secret",
        "POWERSYNC_USE_RS256": "true",
        "POWERSYNC_PRIVATE_KEY_PEM": PEM,
        "POWERSYNC_KID": "rotation-2026-10",
        "TRUSTED_PROXY_HOPS": "2",
    }
    for name, value in values.items():
        monkeypatch.setenv(name, value)


def test_prod_requires_real_secrets() -> None:
    # Fail closed: a non-dev env with the public dev jwt secret / empty stripe secret must refuse.
    with pytest.raises(ValidationError) as caught:
        EnvSettings(env="prod")  # a developer's .env must not satisfy prod
    for name in (
        "BASE_DOMAIN",
        "S3_ACCESS_KEY",
        "S3_SECRET_KEY",
        "STRIPE_SECRET_KEY",
        "TWILIO_AUTH_TOKEN",
        "AUTH_EMAIL_HOOK_SECRET",
        "RESEND_API_KEY",
        "EMAIL_FROM",
        "RESEND_WEBHOOK_SECRET",
        "STRIPE_PLATFORM_WEBHOOK_SECRET",
        "STRIPE_PORTAL_CONFIGURATION",
    ):
        assert name in str(caught.value)
    dev = EnvSettings(env="dev")  # dev keeps the convenient defaults
    assert dev.web_base_url == "http://localhost:8700" and dev.cors_allow_origins == ""


@pytest.mark.parametrize(
    ("env", "base"), [("prod", "clientbridge.ca"), ("staging", "staging.clientbridge.ca")]
)
def test_one_base_domain_derives_every_public_url(
    monkeypatch: pytest.MonkeyPatch, env: Environment, base: str
) -> None:
    _deploy(monkeypatch, env, base)
    settings = EnvSettings()
    assert settings.api_base_url == f"https://api.{base}"
    assert settings.auth_public_url == f"https://api.{base}/auth"
    assert settings.web_base_url == f"https://app.{base}"
    assert settings.book_base_url == f"https://book.{base}"
    assert settings.shop_base_url == f"https://shop.{base}"
    assert settings.page_url("birchbark") == f"https://birchbark.{base}"
    assert settings.pay_base_url == f"https://pay.{base}"
    assert settings.allowed_origins() == [
        f"https://book.{base}",
        f"https://pay.{base}",
        f"https://shop.{base}",
    ]
    assert settings.admin_base_url == f"https://admin.{base}"
    assert settings.app_origins() == [f"https://app.{base}", f"https://admin.{base}"]
    assert settings.auth_session_cookie == SESSION_COOKIE
    assert settings.auth_internal_url == f"https://api.{base}/auth"


def test_a_deploy_reaches_the_auth_service_inside_the_cluster(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _deploy(monkeypatch, "prod", "clientbridge.ca")
    monkeypatch.setenv("AUTH_INTERNAL_URL", "http://auth.prod.svc.cluster.local:4433")
    settings = EnvSettings()
    assert settings.auth_internal_url == "http://auth.prod.svc.cluster.local:4433"
    assert settings.auth_public_url == "https://api.clientbridge.ca/auth"
    monkeypatch.setenv("AUTH_SESSION_COOKIE", "cb_session")
    with pytest.raises(ValidationError, match="AUTH_SESSION_COOKIE"):
        EnvSettings()


@pytest.mark.parametrize(
    "name", ["STRIPE_SECRET_KEY", "S3_SECRET_KEY", "REDIS_URL", "DATABASE_URL", "BASE_DOMAIN"]
)
def test_a_missing_deployed_setting_refuses_to_start(
    monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    _deploy(monkeypatch, "prod", "clientbridge.ca")
    monkeypatch.delenv(name)
    with pytest.raises(ValidationError, match=name):
        EnvSettings()


@pytest.mark.parametrize("value", ["{}", " {} "])
def test_an_empty_previous_keys_secret_means_no_previous_keys(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    _deploy(monkeypatch, "prod", "clientbridge.ca")
    monkeypatch.setenv("POWERSYNC_PREVIOUS_PUBLIC_KEYS", value)
    assert EnvSettings().powersync_previous_public_keys == {}


def test_a_refused_start_does_not_echo_a_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    _deploy(monkeypatch, "prod", "clientbridge.ca")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://api:do-not-print-me@db/clientbridge")
    monkeypatch.delenv("TWILIO_AUTH_TOKEN")
    with pytest.raises(ValidationError, match="TWILIO_AUTH_TOKEN") as caught:
        EnvSettings()
    assert "do-not-print-me" not in str(caught.value)
    assert "sk_live_x" not in str(caught.value)


@pytest.mark.parametrize(
    ("env", "key", "accepted"),
    [
        ("prod", "sk_live_x", True),
        ("prod", "rk_live_x", True),
        ("prod", "sk_test_x", False),
        ("prod", "rk_test_x", False),
        ("staging", "sk_test_x", True),
        ("staging", "rk_test_x", True),
        ("staging", "sk_live_x", False),
        ("staging", "rk_live_x", False),
    ],
)
def test_the_stripe_key_mode_matches_the_environment(
    monkeypatch: pytest.MonkeyPatch, env: Environment, key: str, accepted: bool
) -> None:
    _deploy(monkeypatch, env, "clientbridge.ca" if env == "prod" else "staging.clientbridge.ca")
    monkeypatch.setenv("STRIPE_SECRET_KEY", key)
    if accepted:
        assert EnvSettings().stripe_secret_key == key
        return
    with pytest.raises(ValidationError, match="STRIPE_SECRET_KEY") as caught:
        EnvSettings()
    assert key not in str(caught.value)


@pytest.mark.parametrize("key", ["sk_live_x", "rk_live_x"])
def test_dev_refuses_a_live_stripe_key(key: str) -> None:
    with pytest.raises(ValidationError, match="STRIPE_SECRET_KEY"):
        EnvSettings(env="dev", stripe_secret_key=key)
    assert EnvSettings(env="dev", stripe_secret_key="sk_test_x").stripe_secret_key == "sk_test_x"


@pytest.mark.parametrize("env", ["staging", "prod"])
def test_only_dev_points_stripe_elsewhere(
    monkeypatch: pytest.MonkeyPatch, env: Environment
) -> None:
    _deploy(monkeypatch, env, "clientbridge.ca" if env == "prod" else "staging.clientbridge.ca")
    monkeypatch.setenv("STRIPE_API_BASE", "http://127.0.0.1:9999")
    with pytest.raises(ValidationError, match="STRIPE_API_BASE"):
        EnvSettings()
    dev = EnvSettings(env="dev", stripe_secret_key="sk_test_x", stripe_api_base="http://lane")
    assert dev.stripe_api_base == "http://lane"


@pytest.mark.parametrize("env", ["staging", "prod"])
def test_only_dev_points_the_assistant_elsewhere(
    monkeypatch: pytest.MonkeyPatch, env: Environment
) -> None:
    _deploy(monkeypatch, env, "clientbridge.ca" if env == "prod" else "staging.clientbridge.ca")
    monkeypatch.setenv("ASSISTANT_API_BASE", "http://127.0.0.1:9999")
    with pytest.raises(ValidationError, match="ASSISTANT_API_BASE"):
        EnvSettings()
    monkeypatch.delenv("ASSISTANT_API_BASE")
    assert EnvSettings().assistant_api_base == ""


def test_an_explicit_url_must_agree_with_the_base_domain(monkeypatch: pytest.MonkeyPatch) -> None:
    _deploy(monkeypatch, "staging", "staging.clientbridge.ca")
    monkeypatch.setenv("WEB_BASE_URL", "https://app.staging.clientbridge.ca/")
    assert EnvSettings().web_base_url == "https://app.staging.clientbridge.ca/"
    monkeypatch.setenv("WEB_BASE_URL", "https://app.clientbridge.ca")
    monkeypatch.setenv("CORS_ALLOW_ORIGINS", "https://book.staging.clientbridge.ca")
    with pytest.raises(ValidationError, match="WEB_BASE_URL, CORS_ALLOW_ORIGINS"):
        EnvSettings()


@pytest.mark.parametrize(
    ("env", "base"), [("prod", "clientbridge.ca"), ("staging", "staging.clientbridge.ca")]
)
def test_a_deploy_refuses_to_trust_no_proxies(
    monkeypatch: pytest.MonkeyPatch, env: Environment, base: str
) -> None:
    _deploy(monkeypatch, env, base)
    monkeypatch.setenv("TRUSTED_PROXY_HOPS", "0")
    with pytest.raises(ValidationError, match="TRUSTED_PROXY_HOPS"):
        EnvSettings()
    monkeypatch.delenv("TRUSTED_PROXY_HOPS")
    with pytest.raises(ValidationError, match="TRUSTED_PROXY_HOPS"):
        EnvSettings()


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("REDIS_URL", "redis://localhost:6379/0"),
        ("S3_ENDPOINT", "http://127.0.0.1:9000"),
        ("AUTH_ADMIN_URL", "http://host.docker.internal:4434"),
        ("AUTH_INTERNAL_URL", "http://auth.localhost:4433"),
    ],
)
def test_a_deploy_refuses_a_service_on_this_machine(
    monkeypatch: pytest.MonkeyPatch, name: str, value: str
) -> None:
    _deploy(monkeypatch, "staging", "staging.clientbridge.ca")
    monkeypatch.setenv(name, value)
    with pytest.raises(ValidationError, match=f"{name} must not point at this machine"):
        EnvSettings()


@pytest.mark.parametrize("base", ["base.invalid", "clientbridge.localhost", "clientbridge.test"])
def test_a_deploy_refuses_a_reserved_base_domain(
    monkeypatch: pytest.MonkeyPatch, base: str
) -> None:
    _deploy(monkeypatch, "staging", base)
    with pytest.raises(ValidationError, match="reserved name"):
        EnvSettings()


@pytest.mark.parametrize(
    "sender", ["Clientbridge <no-reply@clientbridge.ca>", "no-reply@localhost", "no-reply"]
)
def test_a_deploy_sends_mail_only_from_its_base_domain(
    monkeypatch: pytest.MonkeyPatch, sender: str
) -> None:
    _deploy(monkeypatch, "staging", "staging.clientbridge.ca")
    monkeypatch.setenv("EMAIL_FROM", sender)
    with pytest.raises(ValidationError, match="EMAIL_FROM must be an address at BASE_DOMAIN"):
        EnvSettings()


async def _busy(scope: Scope, receive: Receive, send: Send) -> None:
    await JSONResponse({}, status_code=429, headers={"Retry-After": "5"})(scope, receive, send)


@pytest.mark.parametrize(
    ("env", "base"), [("prod", "clientbridge.ca"), ("staging", "staging.clientbridge.ca")]
)
async def test_a_deploy_gives_each_origin_only_the_cors_it_needs(
    monkeypatch: pytest.MonkeyPatch, env: Environment, base: str
) -> None:
    _deploy(monkeypatch, env, base)
    cors = SplitCors(_busy, EnvSettings())
    other = "clientbridge.ca" if base != "clientbridge.ca" else "staging.clientbridge.ca"
    expected = {
        f"https://app.{base}": True,
        f"https://book.{base}": False,
        f"https://pay.{base}": False,
        f"https://shop.{base}": False,
        f"https://birchbark.{base}": False,
        f"https://{base}": None,
        f"https://shop.birchbark.{base}": None,
        f"https://app.{other}": None,
        "http://localhost:8700": None,
        "https://customer-site.example": None,
    }
    transport = httpx.ASGITransport(app=cors)
    async with httpx.AsyncClient(transport=transport, base_url=f"https://api.{base}") as client:
        for origin, credentialed in expected.items():
            preflight = await client.options(
                "/v1/me",
                headers={
                    "Origin": origin,
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "content-type,idempotency-key",
                },
            )
            res = await client.get("/v1/me", headers={"Origin": origin})
            allowed = res.headers.get("access-control-allow-origin")
            if credentialed is None:
                assert preflight.status_code == 400 and allowed is None, origin
                continue
            assert preflight.status_code == 200 and allowed == origin, origin
            assert ("access-control-allow-credentials" in res.headers) is credentialed, origin
            assert res.headers["access-control-expose-headers"] == "Retry-After", origin


@pytest.mark.parametrize("base", ["https://clientbridge.ca", "clientbridge.ca/", "Clientbridge.ca"])
def test_the_base_domain_is_a_bare_domain(base: str) -> None:
    with pytest.raises(ValidationError, match="BASE_DOMAIN"):
        EnvSettings(env="dev", base_domain=base)


def test_json_logs_are_one_object_per_line() -> None:
    try:
        raise RuntimeError("boom")
    except RuntimeError:
        record = logging.getLogger("clientbridge.test").makeRecord(
            "clientbridge.test",
            logging.ERROR,
            __file__,
            1,
            "failed %s",
            ("once",),
            sys.exc_info(),
            extra={"job": "reminders"},
        )
    line = JsonFormatter().format(record)
    assert "\n" not in line
    entry = json.loads(line)
    assert entry["level"] == entry["severity"] == "ERROR"
    assert entry["logger"] == "clientbridge.test" and entry["message"] == "failed once"
    assert entry["job"] == "reminders" and "RuntimeError: boom" in entry["exception"]
    assert entry["stack_trace"] == entry["exception"]
    assert entry["stack_trace"].startswith("Traceback (most recent call last):")
    assert entry["time"].endswith("+00:00")


def test_logging_is_configured_once_with_info_level() -> None:
    root = logging.getLogger()
    handlers, level = root.handlers, root.level
    try:
        configure_logging("prod")
        assert root.level == logging.INFO
        assert [type(h.formatter) for h in root.handlers] == [JsonFormatter]
        assert logging.getLogger("arq").handlers == []
        assert logging.getLogger("uvicorn.access").disabled
    finally:
        root.handlers, root.level = handlers, level
        logging.getLogger("uvicorn.access").disabled = False


async def test_each_request_is_logged_by_route_without_its_token(
    unauth: httpx.AsyncClient, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.INFO, logger="clientbridge.requests")
    await unauth.get("/contract/secret-token-value")
    (record,) = [r for r in caplog.records if r.name == "clientbridge.requests"]
    assert record.__dict__["method"] == "GET"
    assert record.__dict__["path"] == "/contract/{token}"
    assert record.__dict__["status"] == 404
    assert isinstance(record.__dict__["duration_ms"], float)
    assert "secret-token-value" not in caplog.text


def test_new_id_has_prefix() -> None:
    assert new_id("business").startswith("bz_")
    assert new_id("invoice").startswith("inv_")


def test_a_run_namespace_ends_every_new_id(monkeypatch: pytest.MonkeyPatch) -> None:
    plain = new_id("booking")
    monkeypatch.setattr(ids, "get_settings", lambda: EnvSettings(env="dev", run_namespace="0420"))
    named = new_id("booking")
    assert re.fullmatch(r"bk_[0-9A-HJKMNP-TV-Z]{22}0420", named)
    assert re.fullmatch(r"bk_[0-9A-HJKMNP-TV-Z]{26}", plain)
    assert len({new_id("line") for _ in range(5000)}) == 5000


@pytest.mark.parametrize("value", ["42", "04200", "042a"])
def test_a_run_namespace_is_four_digits(value: str) -> None:
    with pytest.raises(ValidationError, match="run_namespace"):
        EnvSettings(env="dev", run_namespace=value)


def test_a_deploy_refuses_a_run_namespace(monkeypatch: pytest.MonkeyPatch) -> None:
    _deploy(monkeypatch, "staging", "staging.clientbridge.ca")
    monkeypatch.setenv("RUN_NAMESPACE", "0420")
    with pytest.raises(ValidationError, match="RUN_NAMESPACE"):
        EnvSettings()


def test_sync_token_requires_auth_even_in_dev() -> None:
    res = client.get("/sync/token")
    assert res.status_code == 401


async def test_unhandled_error_still_carries_cors_headers(as_owner: httpx.AsyncClient) -> None:
    def broken() -> None:
        raise RuntimeError("boom")

    app.dependency_overrides[get_payment_gateway] = broken
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get(
            "/v1/connect/status",
            headers={**as_owner.headers, "Origin": "http://localhost:8700"},
        )
    assert res.status_code == 500
    assert res.json()["error"] == "internal_error"
    assert res.headers["access-control-allow-origin"] == "http://localhost:8700"


def test_functional_environment_cannot_inherit_provider_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("STRIPE_SECRET_KEY", "must-not-reach-the-child")
    monkeypatch.setenv("RESEND_API_KEY", "must-not-reach-the-child")
    monkeypatch.setenv("TWILIO_AUTH_TOKEN", "must-not-reach-the-child")
    monkeypatch.setenv("DATABASE_URL", "must-not-reach-the-child")
    child = environment()
    assert child["STRIPE_SECRET_KEY"] == ""
    assert child["RESEND_API_KEY"] == ""
    assert child["TWILIO_AUTH_TOKEN"] == ""
    assert "must-not-reach-the-child" not in child.values()


def test_functional_stack_signs_callbacks_with_its_own_secrets_and_sends_to_no_provider(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("TWILIO_ACCOUNT_SID", "must-not-reach-the-child")
    first = run_stack.Stack(tmp_path / "a", tier.Lease(0, "0001"))
    second = run_stack.Stack(tmp_path / "b", tier.Lease(1, "0002"))
    for name in ("TWILIO_AUTH_TOKEN", "RESEND_WEBHOOK_SECRET"):
        assert first.env[name]
        assert first.env[name] != second.env[name]
    assert first.env["RESEND_WEBHOOK_SECRET"].startswith("whsec_")
    assert first.env["TWILIO_ACCOUNT_SID"] == ""
    assert first.env["RESEND_API_KEY"] == ""


async def test_functional_stack_points_the_assistant_only_at_its_own_stand_in(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(
        "ASSISTANT_API_BASE", "https://northamerica-northeast1-aiplatform.googleapis.com"
    )
    monkeypatch.setenv("ASSISTANT_PROJECT", "must-not-reach-the-child")
    stack = run_stack.Stack(tmp_path / "a", tier.Lease(0, "0001"))
    assert stack.env["ASSISTANT_PROVIDER"] == ""
    assert stack.env["ASSISTANT_API_BASE"] == ""
    with ExitStack() as processes:
        stack.use_model(processes)
        assert stack.env["ASSISTANT_PROVIDER"] == "gemini"
        assert stack.env["ASSISTANT_PROJECT"] == MODEL_PROJECT
        assert stack.env["E2E_MODEL_FAULTS"] == str(tmp_path / "a" / "model" / "faults")
        for name, value in stack.env.items():
            monkeypatch.setenv(name, value)
        settings = EnvSettings()
        assert urlsplit(settings.assistant_api_base).hostname == "127.0.0.1"
        model = GeminiModel(
            project=settings.assistant_project,
            location=settings.assistant_location,
            models=settings.assistant_models,
            api_base=settings.assistant_api_base,
        )
        turn = Turn(role="user", parts=(Text("Hello"),))
        answered = await model.generate(Generation(tier="fast", system="", turns=(turn,)))
        assert answered.text == "Here is my answer to: Hello"
        logged = (tmp_path / "a" / "model" / "requests.log").read_text().splitlines()
        assert [json.loads(line)["status"] for line in logged] == [200]


@pytest.mark.parametrize(
    "failure", ["missing", "empty", "skipped", "retry", "expected_failure", "global_error"]
)
def test_functional_evidence_cannot_certify_missing_or_unclean_work(failure: str) -> None:
    attempt = Attempt(status="passed", retry=0)
    result = FunctionalTest(expectedStatus="passed", status="expected", results=[attempt])
    report = Report(
        errors=[], suites=[Suite(specs=[Spec(title="FLOW-01 real journey", tests=[result])])]
    )
    report.validate_evidence(["FLOW-01"])
    required = ["FLOW-01"]
    if failure == "missing":
        required.append("FLOW-02")
    elif failure == "empty":
        report.suites[0].specs[0].tests = []
    elif failure == "skipped":
        result.status = "skipped"
        attempt.status = "skipped"
    elif failure == "retry":
        attempt.retry = 1
    elif failure == "expected_failure":
        result.expectedStatus = "failed"
        attempt.status = "failed"
    else:
        report.errors = [{"message": "global teardown failed"}]
    with pytest.raises(ValueError):
        report.validate_evidence(required)


def _run(project: str, *statuses: str) -> list[FunctionalTest]:
    return [
        FunctionalTest(
            expectedStatus="passed",
            status="expected" if status == "passed" else "unexpected",
            results=[Attempt(status=status, retry=0)],
            projectName=project,
        )
        for status in statuses
    ]


def test_shard_reports_are_checked_together_for_the_lanes_required_cases(tmp_path: Path) -> None:
    paths: list[Path] = []
    for case in ("FLOW-01 first half", "FLOW-02 second half"):
        report = Report(
            errors=[], suites=[Suite(specs=[Spec(title=case, tests=_run("default", "passed"))])]
        )
        paths.append(tmp_path / f"{case[:7]}.json")
        paths[-1].write_text(report.model_dump_json())
    with pytest.raises(ValueError, match="FLOW-02"):
        merged(paths[:1]).validate_evidence(["FLOW-01", "FLOW-02"])
    merged(paths).validate_evidence(["FLOW-01", "FLOW-02"])
    failing = Report(
        errors=[], suites=[Suite(specs=[Spec(title="FLOW-03", tests=_run("default", "failed"))])]
    )
    paths.append(tmp_path / "failing.json")
    paths[-1].write_text(failing.model_dump_json())
    with pytest.raises(ValueError, match="FLOW-03"):
        merged(paths).validate_evidence(["FLOW-01", "FLOW-02"])


def test_a_shard_is_an_index_within_its_total() -> None:
    assert sharding.shard("2/3") == "2/3"
    for value in ("0/3", "4/3", "2", "a/b"):
        with pytest.raises(argparse.ArgumentTypeError):
            sharding.shard(value)


def _case(file: str, line: int, title: str) -> Spec:
    return Spec(title=title, tests=[], file=file, line=line)


def test_shards_split_cases_by_their_measured_seconds_and_cover_each_once() -> None:
    cases = [
        _case("shell.e2e.ts", 10, "owner: one walk"),
        _case("shell.e2e.ts", 40, "owner: another walk"),
        _case("billing.e2e.ts", 5, "BILL-01 a long case"),
        _case("billing.e2e.ts", 30, "BILL-02 a short case"),
        # a loop declares its cases on one line, so they stay in one shard
        _case("pos.e2e.ts", 7, "SALE-01 in cash"),
        _case("pos.e2e.ts", 7, "SALE-01 by card"),
        _case("new.e2e.ts", 3, "NEW-01 not measured yet"),
    ]
    seconds = {
        "shell.e2e.ts > owner: one walk": 100,
        "shell.e2e.ts > owner: another walk": 90,
        "billing.e2e.ts > BILL-01 a long case": 80,
        "billing.e2e.ts > BILL-02 a short case": 10,
        "pos.e2e.ts > SALE-01 in cash": 20,
        "pos.e2e.ts > SALE-01 by card": 20,
    }
    shards = [sharding.shard_filters(cases, seconds, f"{index}/3") for index in (1, 2, 3)]
    # the unmeasured case counts as the median, 80 seconds
    assert shards == [
        ["e2e/shell.e2e.ts:10"],
        ["e2e/billing.e2e.ts:30", "e2e/pos.e2e.ts:7", "e2e/shell.e2e.ts:40"],
        ["e2e/billing.e2e.ts:5", "e2e/new.e2e.ts:3"],
    ]
    every = [unit for shard in shards for unit in shard]
    assert sorted(every) == sorted({f"e2e/{case.file}:{case.line}" for case in cases})
    assert len(every) == len(set(every))
    # one file's cases run on one worker, so a shard is as long as its longest file at least
    one_file = {"a.ts:1": 60, "a.ts:2": 60, "b.ts:1": 30, "c.ts:1": 30}
    assert sharding.balanced(one_file, 2) == [["a.ts:1", "b.ts:1", "c.ts:1"], ["a.ts:2"]]
    assert sharding.shard_seconds(one_file, ["a.ts:1", "a.ts:2"]) == 120
    assert sharding.shard_seconds(one_file, ["a.ts:1", "b.ts:1", "c.ts:1"]) == 60
    with pytest.raises(ValueError, match="no cases"):
        sharding.shard_filters(cases[:1], seconds, "2/2")


def test_case_seconds_come_from_each_cases_first_attempt() -> None:
    report = Report(
        errors=[],
        suites=[
            Suite(
                specs=[
                    Spec(
                        title="CASE-01 measured",
                        file="clients.e2e.ts",
                        line=4,
                        tests=[
                            FunctionalTest(
                                expectedStatus="passed",
                                status="expected",
                                results=[
                                    Attempt(status="failed", retry=0, duration=41_600),
                                    Attempt(status="passed", retry=1, duration=9_000),
                                ],
                            )
                        ],
                    ),
                    Spec(title="CASE-02 never ran", file="clients.e2e.ts", line=9, tests=[]),
                ]
            )
        ],
    )
    assert report.case_seconds() == {"clients.e2e.ts > CASE-01 measured": 42}


def test_browser_evidence_needs_each_case_in_each_browser() -> None:
    title = "sign up, confirm the email with the mailed code, then open a business"
    report = Report(
        errors=[],
        suites=[Suite(specs=[Spec(title=title, tests=_run("firefox", "passed"))])],
    )
    report.validate_evidence([], {"firefox": [title]})
    with pytest.raises(ValueError, match="in webkit"):
        report.validate_evidence([], {"firefox": [title], "webkit": [title]})
    with pytest.raises(ValueError, match="missing"):
        report.validate_evidence(["sign up"])


def test_every_browser_case_is_tagged_and_named_once() -> None:
    root = Path(__file__).resolve().parents[2] / "frontend" / "apps"
    sources = "\n".join(
        path.read_text()
        for app, pattern in (
            ("web", "*.ts"),
            ("connect", "*.ts"),
            ("connect", "stripe/*.stripe.ts"),
        )
        for path in (root / app / "e2e").glob(pattern)
        if "@browsers" in path.read_text()
    )
    identities = [identity for cases in BROWSER_CASES.values() for identity in cases]
    assert len(identities) == len(set(identities))
    declared = re.findall(rf'test\(\s*"({CASE_ID}) [^"]*",\s*(\{{[^}}]*\}})', sources)
    tagged = {identity for identity, options in declared if "@browsers" in options}
    assert tagged == set(identities)
    tags = re.findall(r'tag: (\[[^\]]*\]|"[^"]*")', sources)
    assert sum('"@browsers"' in tag for tag in tags) == len(identities)
    for identity in sorted(WEBKIT_EXCLUDED):
        assert re.search(
            rf'test\(\s*"{re.escape(identity)} [\s\S]{{0,300}}?{WEBKIT_EXCLUDED_TAG}', sources
        ), identity
    assert sum(WEBKIT_EXCLUDED_TAG in tag for tag in tags) == len(WEBKIT_EXCLUDED)
    config = (root / "web" / "playwright.config.ts").read_text()
    assert f"grepInvert: /{WEBKIT_EXCLUDED_TAG}/" in config


def test_webkit_alone_drops_the_offline_reload_cases() -> None:
    cases = browser_cases("web")
    assert set(cases["firefox"]) >= WEBKIT_EXCLUDED
    assert not WEBKIT_EXCLUDED & set(cases["webkit"])
    assert set(cases["firefox"]) - set(cases["webkit"]) == WEBKIT_EXCLUDED
    assert browser_cases("connect")["webkit"] == browser_cases("connect")["firefox"]


CASE_ID = r"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+"
LANE_FILES = {
    "web": ("apps/web/e2e", "*.e2e.ts"),
    "connect": ("apps/connect/e2e", "*.e2e.ts"),
    "journeys": ("apps/web/e2e", "journeys/*.journey.ts"),
    "filings": ("apps/web/e2e", "*.filing.ts"),
    "stripe": ("apps/connect/e2e", "stripe/*.stripe.ts"),
    "sync": ("packages/sync/e2e", "*.e2e.ts"),
    "native-ios": ("apps/mobile/e2e", "*.yaml"),
    "native-android": ("apps/mobile/e2e", "*.yaml"),
    "native-stripe": ("apps/mobile/e2e", "*.yaml"),
    "stripe-native": ("apps/mobile/e2e", "stripe/*.yaml"),
}


def in_lane(lane: str, text: str) -> bool:
    """Android drops flows tagged ios; only the stand-in Stripe run takes those tagged stripe."""
    if lane.startswith("native-") and ("    - stripe\n" in text) != (lane == "native-stripe"):
        return False
    return lane != "native-android" or "    - ios\n" not in text


def lane_sources(lane: str) -> str:
    folder, pattern = LANE_FILES[lane]
    paths = (functional.ROOT / "frontend" / folder).glob(pattern)
    return "\n".join(text for text in (path.read_text() for path in paths) if in_lane(lane, text))


def written_cases(source: str) -> set[str]:
    return set(re.findall(rf'"({CASE_ID}) ', source)) | set(
        re.findall(rf"^name: ({CASE_ID}) ", source, re.MULTILINE)
    )


def test_every_registered_case_is_written_in_its_lanes_files() -> None:
    for lane in LANE_FILES:
        written = written_cases(lane_sources(lane))
        for identity, case in CASES.items():
            if lane in case.lanes and case.status != "deferred":
                assert identity in written, f"{lane}: {identity}"


def test_every_case_in_a_lanes_files_is_registered_for_that_lane() -> None:
    for lane in LANE_FILES:
        registered = {identity for identity, case in CASES.items() if lane in case.lanes}
        assert written_cases(lane_sources(lane)) <= registered, lane


def test_every_mobile_flow_name_is_a_valid_artifact_path() -> None:
    # each flow names a debug folder, so it fits a file name and upload-artifact's characters
    flows = (functional.ROOT / "frontend" / "apps" / "mobile" / "e2e").rglob("*.yaml")
    names = [re.findall(r"^name: (.*)$", path.read_text(), re.MULTILINE) for path in flows]
    assert not [name for found in names for name in found if set(name) & set('":<>|*?')]
    assert not [name for found in names for name in found if len(name.encode()) > 255]


def test_every_sync_case_is_written_once_and_each_project_is_configured() -> None:
    e2e = functional.ROOT / "frontend" / "packages" / "sync"
    sources = "\n".join(path.read_text() for path in (e2e / "e2e").glob("*.e2e.ts"))
    listed = {case for cases in SYNC_CASES.values() for case in cases}
    listed = {case for case in listed if re.fullmatch(CASE_ID, case)}
    assert listed == {identity for identity, case in CASES.items() if "sync" in case.lanes}
    for identity in listed:
        assert sources.count(f'"{identity} ') == 1, identity
    config = (e2e / "playwright.config.ts").read_text()
    assert "forbidOnly: true" in config
    for project in SYNC_CASES:
        engine, _, storage = project.partition("-")
        assert f'"{engine}"' in config and (not storage or f"-{storage}" in config), project


def test_the_stripe_lane_names_a_phone_as_platform_and_device() -> None:
    assert stripe_lane.native_target("ios:ABC-123") == ("ios", "ABC-123")
    for wrong in ("ios:", "web:ABC", "ABC"):
        with pytest.raises(argparse.ArgumentTypeError):
            stripe_lane.native_target(wrong)


def test_a_builds_publishable_key_is_read_from_its_compiled_config(tmp_path: Path) -> None:
    config = json.dumps({"extra": {"stripePublishableKey": "pk_test_built"}})
    app = tmp_path / "App.app" / "EXConstants.bundle"
    app.mkdir(parents=True)
    (app / "app.config").write_text(config)
    assert native.built_publishable_key("ios", tmp_path / "App.app") == "pk_test_built"
    with zipfile.ZipFile(tmp_path / "app.apk", "w") as apk:
        apk.writestr("assets/app.config", json.dumps({"extra": {}}))
    assert native.built_publishable_key("android", tmp_path / "app.apk") == ""


def test_every_walkthrough_lands_in_exactly_one_native_shard() -> None:
    present = sorted(path.name for path in (native.MOBILE / "e2e").glob("*.yaml"))
    shards = sharding.native_shards(7)
    ran = sorted(flow for shard in shards for flow in [*shard["flows"], *shard["faked"]])
    assert ran == present
    assert [shard["id"] for shard in shards] == ["1", "2", "3", "4", "5", "6", "7"]
    assert [shard["faked"] for shard in shards if shard["faked"]] == [
        ["clients.wallet.yaml", "payouts.yaml"]
    ]
    # the workflow's matrix holds one Android job per shard the planner makes
    workflow = (functional.ROOT / ".github" / "workflows" / "ci.yml").read_text()
    assert "--count 7 " in workflow and "shard: [1, 2, 3, 4, 5, 6, 7]" in workflow
    assert native.native_flows([]) == [*(f"e2e/{flow}" for flow in present), "e2e/assets"]
    assert native.native_flows(["clients.yaml"]) == ["e2e/clients.yaml", "e2e/assets"]
    with pytest.raises(ValueError, match="use fewer shards"):
        sharding.native_shards(len(present))


def test_first_attempts_separate_flakes_from_failures() -> None:
    report = Report(
        errors=[],
        suites=[
            Suite(
                specs=[
                    Spec(title="CASE-01 steady", tests=_run("default", "passed", "passed")),
                    Spec(title="CASE-02 shaky", tests=_run("default", "passed", "failed")),
                    Spec(title="CASE-03 broken", tests=_run("webkit", "timedOut", "failed")),
                ]
            )
        ],
    )
    assert [(o["case"], o["verdict"]) for o in report.first_attempts()] == [
        ("CASE-01 steady", "stable"),
        ("CASE-02 shaky", "flaky"),
        ("CASE-03 broken", "failing"),
    ]
    with pytest.raises(ValueError):
        report.validate_evidence([])


def test_a_shuffled_lane_imports_every_listed_file_in_its_seeded_order(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    listed = ["auth.e2e.ts", "billing.e2e.ts", "clients.e2e.ts", "pos.e2e.ts"]

    def listing(*_: object, **__: object) -> subprocess.CompletedProcess[str]:
        suites = [
            {"file": name, "specs": [{"title": "a case", "tests": [], "file": name, "line": 3}]}
            for name in reversed(listed)
        ]
        return subprocess.CompletedProcess([], 0, json.dumps({"errors": [], "suites": suites}), "")

    monkeypatch.setattr(sharding, "ROOT", tmp_path)
    monkeypatch.setattr(sharding.subprocess, "run", listing)
    stack = argparse.Namespace(project="e2e-000000000000", env={}, directory=tmp_path)
    args = argparse.Namespace(surface="web", project="default", tests=[])
    config = Path(sharding.shuffled_config(cast(run_stack.Stack, stack), args, 7))
    cases = config.parent / "cases"
    wrappers = sorted(cases.glob("*/*.ts"))
    order = [path.name for path in wrappers]
    assert sorted(order) == listed
    assert order == json.loads((tmp_path / "shuffle.json").read_text())["files"]
    assert all(path.read_text() == f'import "../../../../e2e/{path.name}";\n' for path in wrappers)
    again = sharding.shuffled_config(
        cast(run_stack.Stack, argparse.Namespace(**{**vars(stack), "project": "e2e-1"})), args, 7
    )
    rerun = sorted(Path(again).parent.glob("cases/*/*.ts"))
    assert [p.relative_to(cases) for p in wrappers] == [
        p.relative_to(Path(again).parent / "cases") for p in rerun
    ]
    assert 'testMatch: "**/*.ts"' in config.read_text()
    assert str(tmp_path / "frontend" / "apps" / "web") in config.read_text()


def test_functional_cleanup_kills_a_descendant_after_its_leader_exits() -> None:
    child = (
        "import os, signal, socket, time; "
        "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
        "server = socket.socket(); server.bind(('127.0.0.1', 0)); server.listen(); "
        "print(os.getpid(), server.getsockname()[1], flush=True); time.sleep(60)"
    )
    parent = "import subprocess, sys; subprocess.Popen([sys.executable, '-c', sys.argv[1]])"
    process = subprocess.Popen(
        [sys.executable, "-c", parent, child],
        stdout=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        assert process.stdout is not None
        assert readiness.select([process.stdout], [], [], 5)[0]
        descendant, port = (int(value) for value in process.stdout.readline().split())
        assert os.getpgid(descendant) == process.pid
        assert process.wait(timeout=5) == 0
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            pass
        stop(process, grace_seconds=0.1)
        deadline = time.monotonic() + 5
        while True:
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                    pass
            # macOS resets a connection to a listener that is closing, rather than refusing it
            except (ConnectionRefusedError, ConnectionResetError):
                break
            assert time.monotonic() < deadline, "owned descendant survived cleanup"
            time.sleep(0.01)
    finally:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=5)
        if process.stdout is not None:
            process.stdout.close()


def test_functional_cleanup_accepts_a_refused_signal_only_once_the_group_is_gone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    process = subprocess.Popen([sys.executable, "-c", "pass"], start_new_session=True)
    process.wait(timeout=5)

    alive = False

    def refused(_: int, __: int) -> None:
        raise PermissionError

    def group_alive(_: int) -> bool:
        return alive

    monkeypatch.setattr(run_stack.os, "killpg", refused)
    monkeypatch.setattr(run_stack, "group_alive", group_alive)
    run_stack.stop(process)
    alive = True
    with pytest.raises(PermissionError):
        run_stack.stop(process)


class _Runtime:
    def __init__(self, directory: Path, fault: str) -> None:
        self.directory = directory
        self.project = directory.name
        self.api = "http://localhost:1"
        self.fault = fault
        self.env: dict[str, str] = {}
        self.process_cleanup_failed = False
        self.provider_cleanup_attempted = False
        self.data_cleanup_attempted = False
        self.browser_report_written = False
        self.worker_checks: dict[str, object] = {"worker_final": "pending"}

    def configure(self) -> None:
        pass

    def finish_worker(self) -> dict[str, object]:
        self.worker_checks["worker_final"] = "failed" if self.fault == "worker" else "passed"
        return dict(self.worker_checks)

    def require_worker(self) -> None:
        if self.worker_checks["worker_final"] != "passed":
            raise run_stack.WorkerFailed("injected worker stop")

    def start(
        self,
        processes: ExitStack,
        _log: IO[bytes],
        before_api: Callable[[], None] | None = None,
        browser_fixtures: bool = True,
    ) -> None:
        assert not browser_fixtures
        assert before_api is not None
        before_api()
        if self.fault == "callback":
            processes.callback(self.failed_callback)

    def use_builds(self, _log: IO[bytes]) -> None:
        pass

    def failed_callback(self) -> None:
        raise PermissionError("injected callback stop failure")

    def command(self, arguments: list[str], _log: IO[bytes], *, frontend: bool = False) -> None:
        if frontend:
            result = FunctionalTest(
                expectedStatus="passed",
                status="expected",
                results=[Attempt(status="passed", retry=0)],
            )
            browsers = browser_cases("stripe")
            report = Report(
                errors=[],
                suites=[
                    Suite(
                        specs=[
                            Spec(
                                title=f"{identity} harness fixture",
                                tests=[
                                    result,
                                    *(
                                        result.model_copy(update={"projectName": project})
                                        for project, cases in browsers.items()
                                        if identity in cases
                                    ),
                                ],
                            )
                            for identity in REQUIRED_CASES["stripe"]
                        ]
                    )
                ],
            )
            output = self.directory / "browser-results" / "results.json"
            output.parent.mkdir()
            output.write_text(report.model_dump_json())
            self.browser_report_written = True
            if self.fault == "command":
                self.process_cleanup_failed = True
                raise PermissionError("injected command stop failure")
        elif arguments[-1] == "cleanup":
            self.provider_cleanup_attempted = True
            if self.fault == "provider":
                raise RuntimeError("injected provider cleanup failure")

    def cleanup(self) -> None:
        self.data_cleanup_attempted = True
        if self.fault == "data":
            raise RuntimeError("injected data cleanup failure")


class _Relay:
    """Inert socket/provider boundary; relay delivery behavior has its own test suite."""

    def __init__(self, manifest: Path, upstream: str) -> None:
        self.manifest = manifest
        self.upstream = upstream
        self.token = "test-relay-token"
        self.secret = ""
        self.recoveries = 0
        self.closed = False

    def start(self) -> str:
        return "http://localhost:2"

    def recover(self, resend: Callable[[str], None]) -> None:
        assert not self.closed
        assert self.secret == "whsec_harness_fixture"
        self.recoveries += 1

    def close(self) -> None:
        self.closed = True


@pytest.mark.parametrize(
    ("fault", "provider", "process", "data"),
    [
        ("none", "passed", "passed", "passed"),
        ("command", "passed", "failed", "passed"),
        ("callback", "passed", "failed", "passed"),
        ("provider", "failed", "passed", "passed"),
        ("data", "passed", "passed", "failed"),
        ("worker", "passed", "passed", "passed"),
    ],
)
def test_provider_runner_retains_cleanup_failures_without_external_services(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    fault: str,
    provider: str,
    process: str,
    data: str,
) -> None:
    runtime = _Runtime(tmp_path, fault)
    relays: list[_Relay] = []

    def relay(manifest: Path, upstream: str, _account: str) -> _Relay:
        boundary = _Relay(manifest, upstream)
        relays.append(boundary)
        return boundary

    def stack(_directory: Path, _lease: tier.Lease, *, worker: str) -> _Runtime:
        return runtime

    def credentials(
        _profile: str,
        _merchants: Path,
        _publishable_file: Path,
        _mode: str,
        _leased: str | None = None,
    ) -> dict[str, str]:
        return {"STRIPE_TEST_CONNECTED_ACCOUNT": "acct_runner"}

    def listener(_runtime: _Runtime, _processes: ExitStack) -> str:
        return "whsec_harness_fixture"

    monkeypatch.setattr(stripe_lane, "Stack", stack)
    monkeypatch.setattr(stripe_lane, "Relay", relay)
    monkeypatch.setattr(stripe_lane, "stack_credentials", credentials)
    monkeypatch.setattr(stripe_lane, "listener", listener)
    monkeypatch.setattr(stripe_lane, "platform_listener", listener)
    monkeypatch.setattr(
        stripe_lane, "source_snapshot", lambda: {"source_sha256": "harness-fixture"}
    )
    args = argparse.Namespace(
        configure_only=False,
        credentials="environment",
        activation="pointer",
        payout_case=False,
        pair="ci-1",
        shard=None,
        native=None,
        allow_source_changes=False,
        profile="unused",
        merchants=tmp_path / "unused",
        publishable_file=tmp_path / "unused",
        tests=[],
    )
    if fault == "none":
        stripe_lane.run_lane(args, tmp_path, tier.Lease(0, "0001"))
    else:
        error = PermissionError if fault in ("command", "callback") else RuntimeError
        with pytest.raises(error, match="injected"):
            stripe_lane.run_lane(args, tmp_path, tier.Lease(0, "0001"))
    record = json.loads((tmp_path / "run.json").read_text())
    assert record["provider_cleanup"] == provider
    assert record["process_cleanup"] == process
    assert record["data_cleanup"] == data
    assert record["cleanup"] == ("passed" if fault in ("none", "worker") else "failed")
    assert record["outcome"] == ("passed" if fault == "none" else "failed")
    assert record["worker_final"] == ("failed" if fault == "worker" else "passed")
    if fault == "worker":
        assert record["failure_type"] == "WorkerFailed"
    if fault == "data":
        assert record["failure_type"] == "CleanupFailed"
    assert record["source_stable"] is True
    assert runtime.browser_report_written
    assert runtime.provider_cleanup_attempted
    assert runtime.data_cleanup_attempted
    assert len(relays) == 1
    assert relays[0].manifest == tmp_path / "stripe-fixtures.json"
    assert relays[0].upstream == "http://localhost:1/webhooks/stripe"
    assert relays[0].closed
    assert relays[0].recoveries == 2
    assert runtime.env["STRIPE_BROWSER_RELAY_TOKEN"] == "test-relay-token"


RUN = "3a64dda1-0a7a-4c18-82f7-3156fa224117"
ENV = {
    "STRIPE_TEST_SECRET_KEY": "sk_test_fixture",
    "STRIPE_TEST_PLATFORM": "acct_platform",
    "STRIPE_TEST_CONNECTED_ACCOUNT": "acct_a",
    "STRIPE_TEST_OTHER_ACCOUNT": "acct_b",
}


class _Page[T]:
    def __init__(self, rows: list[T]) -> None:
        self.rows = rows

    async def auto_paging_iter(self) -> AsyncIterator[T]:
        for row in self.rows:
            yield row


class _Stripe:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, status: str = "requires_action") -> None:
        monkeypatch.setattr(stripe, "api_key", stripe.api_key)
        monkeypatch.setattr(stripe, "api_version", stripe.api_version)
        self.live = False
        self.environment = "local"
        self.operations: list[str] = []
        self.refunds: list[stripe.Refund] = []
        self.customers = {
            "cus_a": stripe.Customer.construct_from(
                {
                    "id": "cus_a",
                    "object": "customer",
                    "livemode": False,
                    "metadata": {
                        "clientbridge_qa": "payments",
                        "clientbridge_qa_environment": "local",
                        "clientbridge_qa_run": RUN,
                        "clientbridge_qa_invoice": "inv_a",
                        "clientbridge_qa_client": "cl_a",
                    },
                },
                "sk_test_fixture",
            )
        }
        self.payment = stripe.PaymentIntent.construct_from(
            {
                "id": "pi_a",
                "object": "payment_intent",
                "livemode": False,
                "customer": "cus_a",
                "amount": 2000,
                "currency": "cad",
                "status": status,
                "metadata": {"invoice_id": "inv_a", "business_id": "bz_birchbark"},
                "latest_charge": "ch_a" if status == "succeeded" else None,
            },
            "sk_test_fixture",
        )
        self.charge = stripe.Charge.construct_from(
            {
                "id": "ch_a",
                "object": "charge",
                "livemode": False,
                "payment_intent": "pi_a",
                "amount": 2000,
                "amount_refunded": 0,
            },
            "sk_test_fixture",
        )
        monkeypatch.setattr(stripe.Account, "retrieve_async", self.account)
        monkeypatch.setattr(stripe.Balance, "retrieve_async", self.balance)
        monkeypatch.setattr(stripe.Customer, "retrieve_async", self.customer)
        monkeypatch.setattr(stripe.PaymentIntent, "list_async", self.intents)
        monkeypatch.setattr(stripe.PaymentIntent, "retrieve_async", self.intent)
        monkeypatch.setattr(stripe.PaymentIntent, "cancel_async", self.cancel)
        monkeypatch.setattr(stripe.Charge, "retrieve_async", self.get_charge)
        monkeypatch.setattr(stripe.Refund, "list_async", self.get_refunds)
        monkeypatch.setattr(stripe.Refund, "create_async", self.refund)

    async def account(self, account_id: str | None = None, **_options: object) -> stripe.Account:
        return stripe.Account.construct_from(
            {
                "id": account_id or "acct_platform",
                "object": "account",
                "metadata": {
                    "clientbridge_qa": "payments",
                    "clientbridge_qa_environment": self.environment,
                    "clientbridge_qa_slot": "a" if account_id == "acct_a" else "b",
                },
            },
            "sk_test_fixture",
        )

    async def balance(self, **_options: object) -> stripe.Balance:
        return stripe.Balance.construct_from(
            {"object": "balance", "livemode": self.live}, "sk_test_fixture"
        )

    async def customer(self, customer_id: str, **options: object) -> stripe.Customer:
        assert options["stripe_account"] == "acct_a"
        return self.customers[customer_id]

    async def intents(self, **options: object) -> _Page[stripe.PaymentIntent]:
        assert options == {"customer": "cus_a", "stripe_account": "acct_a"}
        return _Page([self.payment])

    async def intent(self, intent_id: str, **options: object) -> stripe.PaymentIntent:
        assert intent_id == "pi_a" and options["stripe_account"] == "acct_a"
        return self.payment

    async def cancel(self, intent_id: str, **options: object) -> stripe.PaymentIntent:
        assert intent_id == "pi_a" and options["stripe_account"] == "acct_a"
        self.operations.append("cancel")
        self.payment.status = "canceled"
        return self.payment

    async def get_charge(self, charge_id: str, **options: object) -> stripe.Charge:
        assert charge_id == "ch_a" and options["stripe_account"] == "acct_a"
        return self.charge

    async def get_refunds(self, **options: object) -> _Page[stripe.Refund]:
        assert options == {"charge": "ch_a", "stripe_account": "acct_a"}
        return _Page(self.refunds)

    async def refund(self, **options: object) -> stripe.Refund:
        assert options["payment_intent"] == "pi_a" and options["stripe_account"] == "acct_a"
        assert options["refund_application_fee"] is True
        assert options["amount"] == 2000
        assert options["idempotency_key"] == f"browser:{RUN}:pi_a:cleanup:2000"
        self.operations.append("refund")
        result = stripe.Refund.construct_from(
            {"id": "re_a", "object": "refund", "amount": 2000, "status": "succeeded"},
            "sk_test_fixture",
        )
        self.refunds.append(result)
        self.charge.amount_refunded = 2000
        return result


def _manifest() -> Manifest:
    return Manifest(
        run_id=UUID(RUN),
        account="acct_a",
        platform="acct_platform",
        business="bz_birchbark",
        database={},
        fixtures=[Fixture(invoice="inv_a", client="cl_a", customer="cus_a")],
    )


@pytest.mark.parametrize("status", ["requires_action", "succeeded"])
async def test_recovery_plans_without_writes_then_is_idempotent(
    monkeypatch: pytest.MonkeyPatch, status: str
) -> None:
    boundary = _Stripe(monkeypatch, status)
    planned = await recover(_manifest(), ENV, "local", apply=False)
    assert planned[0]["status"] == ("planned_refund" if status == "succeeded" else "planned_cancel")
    assert boundary.operations == []
    first = await recover(_manifest(), ENV, "local", apply=True)
    second = await recover(_manifest(), ENV, "local", apply=True)
    assert first[0]["status"] == ("succeeded" if status == "succeeded" else "canceled")
    assert second[0]["status"] == (
        "already_refunded" if status == "succeeded" else "already_canceled"
    )
    assert boundary.operations == (["refund"] if status == "succeeded" else ["cancel"])


@pytest.mark.parametrize(
    "fault", ["live", "environment", "customer", "invoice", "amount", "processing"]
)
async def test_recovery_refuses_unproven_or_unsafe_objects_without_mutation(
    monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    boundary = _Stripe(monkeypatch)
    if fault == "live":
        boundary.live = True
    elif fault == "environment":
        boundary.environment = "ci"
    elif fault == "customer":
        metadata = boundary.customers["cus_a"].metadata
        assert metadata is not None
        metadata["clientbridge_qa_run"] = "another-run"
    elif fault == "invoice":
        boundary.payment.metadata["invoice_id"] = "inv_someone_else"
    elif fault == "amount":
        boundary.payment.amount = 3000
    else:
        boundary.payment.status = "processing"
    with pytest.raises(ValueError):
        await recover(_manifest(), ENV, "local", apply=True)
    assert boundary.operations == []


async def test_recovery_validates_all_customers_before_mutating_the_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boundary = _Stripe(monkeypatch)
    manifest = _manifest()
    manifest.fixtures.append(Fixture(invoice="inv_b", client="cl_b", customer="cus_b"))
    boundary.customers["cus_b"] = stripe.Customer.construct_from(
        {"id": "cus_b", "object": "customer", "livemode": False, "metadata": {}}, "sk_test_fixture"
    )
    with pytest.raises(ValueError, match="customer ownership"):
        await recover(manifest, ENV, "local", apply=True)
    assert boundary.operations == []


async def test_recovery_never_certifies_a_pending_refund_as_clean(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boundary = _Stripe(monkeypatch, "succeeded")
    boundary.charge.amount_refunded = 2000
    boundary.refunds.append(
        stripe.Refund.construct_from(
            {"id": "re_a", "object": "refund", "amount": 2000, "status": "pending"},
            "sk_test_fixture",
        )
    )
    with pytest.raises(ValueError, match="unsettled refund"):
        await recover(_manifest(), ENV, "local", apply=True)
    assert boundary.operations == []


async def test_recovery_keeps_a_charge_whose_bank_failed_its_refund(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boundary = _Stripe(monkeypatch, "succeeded")

    async def refused(**_options: object) -> stripe.Refund:
        boundary.operations.append("refund")
        raise stripe.InvalidRequestError("a previous attempt to refund this charge failed", None)

    monkeypatch.setattr(stripe.Refund, "create_async", refused)
    with pytest.raises(stripe.InvalidRequestError):
        await recover(_manifest(), ENV, "local", apply=True)
    boundary.refunds.append(
        stripe.Refund.construct_from(
            {
                "id": "re_a",
                "object": "refund",
                "amount": 500,
                "status": "failed",
                "failure_reason": None,
            },
            "sk_test_fixture",
        )
    )
    applied = await recover(_manifest(), ENV, "local", apply=True)
    assert applied[0]["status"] == "refund_refused"
    assert boundary.operations == ["refund", "refund"]


def test_recovery_refuses_incomplete_manifest_lineage() -> None:
    with pytest.raises(ValidationError, match="incomplete registered customer lineage"):
        Manifest(
            run_id=UUID(RUN),
            account="acct_a",
            platform="acct_platform",
            business="bz_birchbark",
            database={},
            fixtures=[Fixture(invoice="inv_a", client="cl_a")],
        )


class _Disputes:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, boundary: _Stripe, status: str) -> None:
        boundary.charge["disputed"] = True
        self.boundary = boundary
        self.dispute = stripe.Dispute.construct_from(
            {
                "id": "du_a",
                "object": "dispute",
                "livemode": False,
                "charge": "ch_a",
                "amount": 2000,
                "status": status,
            },
            "sk_test_fixture",
        )
        monkeypatch.setattr(stripe.Dispute, "list_async", self.list)
        monkeypatch.setattr(stripe.Dispute, "modify_async", self.modify)

    async def list(self, **options: object) -> _Page[stripe.Dispute]:
        assert options == {"charge": "ch_a", "stripe_account": "acct_a"}
        return _Page([self.dispute])

    async def modify(self, dispute_id: str, **options: object) -> stripe.Dispute:
        assert dispute_id == "du_a" and options["submit"] is True
        assert options["evidence"] == {"uncategorized_text": "losing_evidence"}
        self.boundary.operations.append("lose")
        self.dispute.status = "lost"
        return self.dispute


async def test_recovery_leaves_a_lost_dispute_unrefunded(monkeypatch: pytest.MonkeyPatch) -> None:
    boundary = _Stripe(monkeypatch, "succeeded")
    _Disputes(monkeypatch, boundary, "lost")
    planned = await recover(_manifest(), ENV, "local", apply=False)
    applied = await recover(_manifest(), ENV, "local", apply=True)
    assert planned[0]["status"] == applied[0]["status"] == "dispute_lost"
    assert boundary.operations == []


async def test_recovery_loses_an_open_dispute_before_proving_the_charge_clean(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boundary = _Stripe(monkeypatch, "succeeded")
    _Disputes(monkeypatch, boundary, "needs_response")
    planned = await recover(_manifest(), ENV, "local", apply=False)
    assert planned[0]["status"] == "planned_dispute_loss"
    assert boundary.operations == []
    applied = await recover(_manifest(), ENV, "local", apply=True)
    assert applied[0]["status"] == "dispute_lost"
    assert boundary.operations == ["lose"]


async def test_recovery_refunds_a_charge_whose_dispute_was_won(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    boundary = _Stripe(monkeypatch, "succeeded")
    _Disputes(monkeypatch, boundary, "won")
    applied = await recover(_manifest(), ENV, "local", apply=True)
    assert applied[0]["status"] == "succeeded"
    assert boundary.operations == ["refund"]


def test_client_fixtures_cannot_share_a_customer_with_another_fixture() -> None:
    manifest = _manifest().model_dump(mode="json")
    manifest["client_fixtures"] = [{"client": "cl_b", "customer": "cus_a"}]
    with pytest.raises(ValidationError, match="ownership overlaps"):
        Manifest.model_validate(manifest)
    manifest["client_fixtures"] = [{"client": "cl_b"}]
    with pytest.raises(ValidationError, match="incomplete registered customer lineage"):
        Manifest.model_validate(manifest)
    with pytest.raises(ValueError, match="duplicate client fixture"):
        stripe_clients.client_fixtures(
            {
                "client_fixtures": [
                    {"client": "cl_b", "clock": "clock_a"},
                    {"client": "cl_c", "clock": "clock_a"},
                ]
            }
        )


def test_only_a_registered_customer_owns_a_redelivered_event() -> None:
    state: dict[str, object] = {
        "run_id": RUN,
        "fixtures": [{"invoice": "inv_a", "client": "cl_a", "customer": "cus_a"}],
        "client_fixtures": [{"client": "cl_b", "customer": "cus_b"}],
    }
    assert stripe_relay.registered_tags(state, "cus_a")["clientbridge_qa_invoice"] == "inv_a"
    assert stripe_relay.registered_tags(state, "cus_b")["clientbridge_qa_purchaser"] == "cl_b"
    with pytest.raises(ValueError, match="not a registered fixture"):
        stripe_relay.registered_tags(state, "cus_someone_else")


@pytest.mark.parametrize("incomplete", [False, True])
async def test_recovery_cli_preserves_failed_evidence_and_redacts_credentials(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    incomplete: bool,
) -> None:
    boundary = _Stripe(monkeypatch)
    directory = tmp_path / ".scratchpad" / "e2e-aaaaaaaaaaaa"
    directory.mkdir(parents=True)
    state = directory / "stripe-fixtures.json"
    original = directory / "run.json"
    payload = _manifest().model_dump(mode="json")
    if incomplete:
        payload["fixtures"][0].pop("customer")
    state.write_text(json.dumps(payload))
    original.write_text(
        json.dumps({"surface": "connect-stripe", "outcome": "failed", "provider_cleanup": "failed"})
    )
    before = (state.read_bytes(), original.read_bytes())

    def credentials(
        _mode: str, _profile: str, _merchants: Path, _leased: str | None
    ) -> dict[str, str]:
        return ENV

    monkeypatch.setattr(stripe_recovery, "ROOT", tmp_path)
    monkeypatch.setattr(stripe_recovery, "recovery_credentials", credentials)
    argv = ["--state", str(state), "--apply"]
    assert await stripe_recovery.recover_main(argv) == (1 if incomplete else 0)
    history = json.loads((directory / "provider-recovery.json").read_text())
    assert history[0]["status"] == ("failed" if incomplete else "verified_clean")
    assert history[0]["original_outcome"] == "failed"
    assert boundary.operations == ([] if incomplete else ["cancel"])
    if not incomplete:
        assert await stripe_recovery.recover_main(argv) == 0
        assert boundary.operations == ["cancel"]
        assert len(json.loads((directory / "provider-recovery.json").read_text())) == 2
    assert (state.read_bytes(), original.read_bytes()) == before
    assert "sk_test_fixture" not in capsys.readouterr().out


@pytest.mark.parametrize(
    ("instant", "expected"),
    [
        ("2026-01-01T07:59:00+00:00", "2025-10-01T12:00:00-07:00"),
        ("2026-01-01T08:00:00+00:00", "2026-01-01T12:00:00-08:00"),
        ("2026-03-20T12:00:00+00:00", "2026-01-01T12:00:00-08:00"),
        ("2026-04-01T07:00:00+00:00", "2026-04-01T12:00:00-07:00"),
        ("2026-10-01T06:59:00+00:00", "2026-07-01T12:00:00-07:00"),
        ("2026-12-15T12:00:00+00:00", "2026-10-01T12:00:00-07:00"),
    ],
)
def test_filings_anchor_uses_local_quarter_and_anchor_dst(instant: str, expected: str) -> None:
    assert builds.filing_seed_anchor(datetime.fromisoformat(instant)).isoformat() == expected


@pytest.mark.parametrize("value", ["2026-10-01", "2026-10-01T12:00:00", "invalid"])
def test_filings_seed_rejects_ambiguous_instant(value: str) -> None:
    with pytest.raises(argparse.ArgumentTypeError):
        builds.seed_timestamp(value)


@pytest.mark.parametrize("value", [None, "2026-10-01T12:00:00-07:00", "2026-10-01T19:00:00Z"])
def test_functional_first_seed_forwards_only_explicit_anchor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str | None
) -> None:
    at = builds.seed_timestamp(value) if value is not None else None
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0420"), seed_as_of=at)
    calls: list[tuple[list[str], dict[str, str] | None]] = []

    def command(
        arguments: list[str],
        log: IO[bytes],
        *,
        frontend: bool = False,
        env: dict[str, str] | None = None,
    ) -> None:
        calls.append((arguments, env))

    monkeypatch.setattr(stack, "command", command)
    stack.seed(io.BytesIO())
    module = [sys.executable, "-m", "e2e.namespace", "seed", "0420"]
    expected = [*module, "--output", str(tmp_path / "demo.json")]
    if at is not None:
        expected.extend(["--as-of", at.isoformat()])
        assert stack.env["E2E_SEED_AS_OF"] == at.isoformat()
    else:
        assert "E2E_SEED_AS_OF" not in stack.env
    assert calls == [(expected, {"RUN_NAMESPACE": ""})]
    assert not any(key.startswith("CLOCK") for key in stack.env)


@pytest.mark.parametrize(
    "arguments",
    [
        ["--surface", "filings", "--project", "pseudo"],
        ["--cleanup", "e2e-123456789abc", "--seed-as-of", "2026-10-01T12:00:00-07:00"],
        ["--seed-as-of", "2026-10-01T12:00:00"],
    ],
)
def test_functional_invalid_seed_modes_fail_before_infrastructure(
    monkeypatch: pytest.MonkeyPatch, arguments: list[str]
) -> None:
    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("invalid arguments must not construct a stack")

    monkeypatch.setattr(functional, "Stack", forbidden)
    monkeypatch.setattr(sys, "argv", ["e2e_stack", *arguments])
    with pytest.raises(SystemExit) as error:
        functional.main()
    assert error.value.code == 2


@pytest.mark.parametrize(
    ("process", "provider", "expected"),
    [
        ("passed", "failed", "failed"),
        ("passed", "pending", "incomplete"),
        ("passed", "unknown", "incomplete"),
        ("failed", "passed", "failed"),
        ("failed", "pending", "failed"),
        (None, "passed", "incomplete"),
        ("pending", "passed", "incomplete"),
        ("unknown", None, "incomplete"),
        ("passed", None, "passed"),
        ("passed", "passed", "passed"),
        ("passed", "not_started", "passed"),
    ],
)
def test_the_reaper_purges_the_recorded_namespace_and_keeps_provider_and_process_evidence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    process: str | None,
    provider: str | None,
    expected: str,
) -> None:
    project = "e2e-123456789abc"
    directory = tmp_path / ".scratchpad" / project
    directory.mkdir(parents=True)
    (directory / "tier.json").write_text(json.dumps({"namespace": "0420", "slot": 2}))
    original: dict[str, object] = {
        "outcome": "failed",
        "failure_type": "OriginalProviderOrBrowserFailure",
        "provider_cleanup_failure": {"type": "OriginalRecoveryFailure"},
        "data_cleanup": "pending",
        "cleanup": "failed",
    }
    if process is not None:
        original["process_cleanup"] = process
    if provider is not None:
        original["provider_cleanup"] = provider
    metadata = directory / "run.json"
    metadata.write_text(json.dumps(original))
    purged: list[tuple[str, str, Path]] = []

    def purge(namespace: str, redis_url: str, record: Path) -> None:
        purged.append((namespace, redis_url, record))

    _tier_at(monkeypatch, tmp_path / "tier")
    monkeypatch.setattr(functional, "ROOT", tmp_path)
    monkeypatch.setattr(functional, "purge", purge)
    monkeypatch.setattr(sys, "argv", ["e2e_stack", "--cleanup", project])
    functional.main()
    actual = json.loads(metadata.read_text())
    redis = f"redis://localhost:{tier.PORTS['redis']}/3"
    assert purged == [("0420", redis, directory / "purge.json")]
    assert actual["cleanup"] == expected
    assert actual["data_cleanup"] == "passed"
    assert datetime.fromisoformat(actual.pop("reaped_at")).utcoffset() is not None
    preserved = {
        key: value for key, value in actual.items() if key not in ("cleanup", "data_cleanup")
    }
    assert preserved == {
        key: value for key, value in original.items() if key not in ("cleanup", "data_cleanup")
    }


def test_the_reaper_leaves_a_run_that_holds_its_namespace_and_needs_its_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = "e2e-123456789abc"
    directory = tmp_path / ".scratchpad" / project
    directory.mkdir(parents=True)
    _tier_at(monkeypatch, tmp_path / "tier")
    monkeypatch.setattr(functional, "ROOT", tmp_path)
    purged: list[str] = []

    def purge(namespace: str, redis_url: str, record: Path) -> None:
        purged.append(namespace)

    monkeypatch.setattr(functional, "purge", purge)
    monkeypatch.setattr(sys, "argv", ["e2e_stack", "--cleanup", project])
    with pytest.raises(SystemExit) as missing:
        functional.main()
    assert missing.value.code == 2
    (directory / "tier.json").write_text(json.dumps({"namespace": "0420", "slot": 0}))
    _draws(monkeypatch, 420)
    with tier.lease() as lease:
        assert lease.namespace == "0420" and tier.namespace_held("0420")
        with pytest.raises(SystemExit) as live:
            functional.main()
        assert live.value.code == 2
    assert purged == []
    functional.main()
    assert purged == ["0420"]


def _worker(stack: run_stack.Stack, code: str) -> subprocess.Popen[bytes]:
    stack.worker = subprocess.Popen([sys.executable, "-c", code], start_new_session=True)
    return stack.worker


def _log(stack: run_stack.Stack, *lines: str) -> None:
    with (stack.directory / "worker.log").open("a") as log:
        for line in lines:
            log.write(f"2026-10-25 09:00:15,000 INFO arq.worker {line}\n")


def test_functional_browsers_wait_for_a_live_worker_heartbeat(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0001"))
    beats: list[bool] = [False, True]
    monkeypatch.setattr(stack, "worker_heartbeat", lambda: beats.pop(0))
    exited = _worker(stack, "pass")
    exited.wait(timeout=10)
    with pytest.raises(run_stack.WorkerFailed, match="no heartbeat"):
        stack.await_worker(seconds=5)
    assert stack.worker_checks["worker_heartbeat"] == "failed"
    assert beats == [False, True]
    running = _worker(stack, "import time; time.sleep(30)")
    try:
        stack.await_worker(seconds=10)
    finally:
        stop(running, grace_seconds=5)
    assert stack.worker_checks["worker_heartbeat"] == "passed"
    assert beats == []


def test_functional_probe_runs_a_real_cron_entry_by_its_scheduled_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from arq.cron import CronJob

    from clientbridge.tasks.worker import WorkerSettings

    enqueued: list[tuple[str, str | None]] = []
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0001"))
    stack.env["REDIS_URL"] = "redis://localhost:1/0"

    class Pool:
        async def enqueue_job(self, function: str, *, _job_id: str | None = None) -> object:
            enqueued.append((function, _job_id))
            _log(stack, f"  0.01s ← {function} ● 0")
            return object()

        async def aclose(self) -> None:
            pass

    async def pool(_settings: object) -> Pool:
        return Pool()

    monkeypatch.setattr(run_stack, "create_pool", pool)
    running = _worker(stack, "import time; time.sleep(30)")
    try:
        stack.probe_schedule(seconds=10)
    finally:
        stop(running, grace_seconds=5)
    names = [job.name for job in WorkerSettings.cron_jobs if isinstance(job, CronJob)]
    assert [function for function, _ in enqueued] == [f"cron:{run_stack.PROBE_JOB}"]
    assert enqueued[0][0] in names
    assert (enqueued[0][1] or "").startswith("e2e-probe:")
    assert stack.worker_checks["worker_probe"] == "passed"


def test_functional_probe_fails_when_the_cron_job_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0001"))
    stack.env["REDIS_URL"] = "redis://localhost:1/0"

    class Pool:
        async def enqueue_job(self, function: str, *, _job_id: str | None = None) -> object:
            _log(stack, f"  0.01s ! {function} failed, RuntimeError: injected")
            return object()

        async def aclose(self) -> None:
            pass

    async def pool(_settings: object) -> Pool:
        return Pool()

    monkeypatch.setattr(run_stack, "create_pool", pool)
    running = _worker(stack, "import time; time.sleep(30)")
    try:
        with pytest.raises(run_stack.WorkerFailed, match="probed cron job"):
            stack.probe_schedule(seconds=10)
    finally:
        stop(running, grace_seconds=5)
    assert stack.worker_checks["worker_probe"] == "failed"


@pytest.mark.parametrize(
    ("lines", "alive", "schedule", "final"),
    [
        ([f"  0.01s ← cron:{run_stack.PROBE_JOB} ● 0"], True, "failed", "passed"),
        (["  0.02s ← cron:send_deliveries ● 1"], True, "passed", "passed"),
        (["  0.02s ← cron:send_deliveries ● 1"], False, "passed", "failed"),
        (
            ["  0.02s ← cron:send_deliveries ● 1", "  0.03s ! cron:reconcile_ledger failed, X: y"],
            True,
            "failed",
            "passed",
        ),
    ],
)
def test_functional_run_records_the_scheduler_and_a_worker_alive_at_the_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    lines: list[str],
    alive: bool,
    schedule: str,
    final: str,
) -> None:
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0001"))
    stack.worker_checks.update(worker_heartbeat="passed", worker_probe="passed")
    monkeypatch.setattr(stack, "worker_heartbeat", lambda: alive)
    _log(stack, *lines)
    running = _worker(stack, "import time; time.sleep(30)")
    try:
        evidence = stack.finish_worker(seconds=0.5)
    finally:
        stop(running, grace_seconds=5)
    assert evidence["worker_schedule"] == schedule
    assert evidence["worker_final"] == final
    assert evidence["scheduled_jobs"] == run_stack.scheduled_jobs(tmp_path / "worker.log")
    if schedule == final == "passed":
        stack.require_worker()
    else:
        with pytest.raises(run_stack.WorkerFailed):
            stack.require_worker()


def test_functional_run_without_a_started_worker_keeps_pending_checks(tmp_path: Path) -> None:
    stack = run_stack.Stack(tmp_path, tier.Lease(0, "0001"))
    assert stack.finish_worker(seconds=0) == {
        "worker_heartbeat": "pending",
        "worker_probe": "pending",
        "worker_schedule": "pending",
        "worker_final": "pending",
    }
    with pytest.raises(run_stack.WorkerFailed, match="worker_heartbeat"):
        stack.require_worker()


def _tier_at(monkeypatch: pytest.MonkeyPatch, path: Path) -> None:
    (path / "slots").mkdir(parents=True)
    (path / "runs").mkdir()
    monkeypatch.setattr(tier, "TIER", path)
    # these locks live in a temp folder, so the real slot ports may belong to a live run
    monkeypatch.setattr(tier, "clear_ports", _leave_ports)


def _leave_ports(slot: int) -> None:
    pass


def _draws(monkeypatch: pytest.MonkeyPatch, *values: int) -> None:
    queue = list(values)

    def draw(_stop: int) -> int:
        return queue.pop(0)

    monkeypatch.setattr(tier.random, "randrange", draw)


def test_leases_take_distinct_slots_and_namespaces_and_wait_when_all_are_held(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _tier_at(monkeypatch, tmp_path)
    monkeypatch.setattr(tier, "SLOTS", 2)
    _draws(monkeypatch, 42, 42, 43)
    waits: list[float] = []

    def sleep(seconds: float) -> None:
        waits.append(seconds)
        raise TimeoutError

    with tier.lease() as first:
        first.register("http://localhost:9999", keys=True)
        with tier.lease() as second:
            assert (first.slot, first.namespace, second.slot, second.namespace) == (
                0,
                "0042",
                1,
                "0043",
            )
            assert (second.web_port, second.pseudo_port, second.admin_port) == tier.origins(1)
            assert second.redis_url == f"redis://localhost:{tier.PORTS['redis']}/2"
            assert second.bucket == "e2e-0043"
            assert json.loads((tmp_path / "runs" / "0042.json").read_text()) == {
                "api": "http://host.docker.internal:9999",
                "keys": True,
                "slot": 0,
                "pid": os.getpid(),
            }
            monkeypatch.setattr(tier.time, "sleep", sleep)
            with pytest.raises(TimeoutError), tier.lease(poll_seconds=0.5):
                pass
    assert waits == [0.5]
    assert list((tmp_path / "runs").iterdir()) == []
    _draws(monkeypatch, 7)
    with tier.lease() as again:
        assert (again.slot, again.namespace) == (0, "0007")


def test_a_crashed_runs_registration_is_stale_even_once_its_slot_is_taken_again(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _tier_at(monkeypatch, tmp_path)
    crashed = {"api": "http://host.docker.internal:2", "keys": False, "slot": 0, "pid": 1}
    (tmp_path / "runs" / "0042.json").write_text(json.dumps(crashed))
    _draws(monkeypatch, 42, 7)
    with tier.lease() as held:
        held.register("http://localhost:1")
        assert (held.slot, held.namespace) == (0, "0007")
        assert tier.slot_held(0) and tier.namespace_held("0007")
        assert tier.stale_namespaces() == ["0042"]
    assert not tier.slot_held(0) and not tier.namespace_held("0007")


def test_concurrent_leases_never_share_a_namespace_when_draws_collide(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _tier_at(monkeypatch, tmp_path)
    _draws(monkeypatch, 42, 42, 43)
    with tier.lease() as first, tier.lease() as second:
        assert (first.namespace, second.namespace) == ("0042", "0043")
        assert (first.slot, second.slot) == (0, 1)


def test_differences_name_what_the_tier_was_built_from_differently() -> None:
    assert tier.differences({"migrations": "a"}, None) == ["the tier has never been started"]
    current = {"migrations": "a", "auth": "b", "tier": "c"}
    assert tier.differences(current, {"migrations": "a", "auth": "x"}) == ["auth", "tier"]
    assert tier.differences(current, dict(current)) == []


@pytest.mark.parametrize(
    ("built", "up", "shared", "calls"),
    [
        ("head", True, False, []),
        (None, False, False, ["start"]),
        ("old", False, False, ["start"]),
        ("old", True, False, ["destroy", "start"]),
        ("head", True, True, ["wait"]),
        ("old", True, True, None),
    ],
)
def test_holding_the_tier_rebuilds_it_only_when_alone(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    built: str | None,
    up: bool,
    shared: bool,
    calls: list[str] | None,
) -> None:
    _tier_at(monkeypatch, tmp_path)
    made: list[str] = []
    monkeypatch.setattr(tier, "fingerprint", lambda: {"migrations": "head"})
    monkeypatch.setattr(tier, "recorded", lambda: None if built is None else {"migrations": built})
    monkeypatch.setattr(tier, "running", lambda: set(tier.SERVICES) if up else set[str]())
    monkeypatch.setattr(tier, "healthy", lambda: True)
    monkeypatch.setattr(tier, "wait_healthy", lambda _seconds=120: made.append("wait"))
    monkeypatch.setattr(tier, "start", lambda: made.append("start"))
    monkeypatch.setattr(tier, "destroy", lambda: made.append("destroy"))
    with (tmp_path / "tier.lock").open("a") as other:
        if shared:
            fcntl.flock(other, fcntl.LOCK_SH)
        if calls is None:
            with pytest.raises(SystemExit, match="built from other code"), tier.hold():
                pytest.fail("a run must not use a tier built from other code")
        else:
            with tier.hold():
                assert made == calls
    assert made == (calls or [])


@pytest.mark.parametrize(
    ("built", "shared", "calls"),
    [
        ({"migrations": "other", "tier": "same"}, False, []),
        ({"migrations": "other", "tier": "same"}, True, ["wait"]),
        ({"migrations": "head", "tier": "older"}, True, None),
    ],
)
def test_the_backend_suite_uses_a_tier_built_from_other_migrations(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    built: dict[str, str],
    shared: bool,
    calls: list[str] | None,
) -> None:
    _tier_at(monkeypatch, tmp_path)
    made: list[str] = []
    monkeypatch.setattr(tier, "fingerprint", lambda: {"migrations": "head", "tier": "same"})
    monkeypatch.setattr(tier, "recorded", lambda: built)
    monkeypatch.setattr(tier, "running", lambda: set(tier.SERVICES))
    monkeypatch.setattr(tier, "healthy", lambda: True)
    monkeypatch.setattr(tier, "wait_healthy", lambda _seconds=120: made.append("wait"))
    monkeypatch.setattr(tier, "start", lambda: made.append("start"))
    monkeypatch.setattr(tier, "destroy", lambda: made.append("destroy"))
    with (tmp_path / "tier.lock").open("a") as other:
        if shared:
            fcntl.flock(other, fcntl.LOCK_SH)
        if calls is None:
            with pytest.raises(SystemExit, match="built from other code"), tier.hold(("tier",)):
                pytest.fail("the suite must not use a tier whose services are configured otherwise")
        else:
            with tier.hold(("tier",)):
                assert made == calls
    assert made == (calls or [])


def test_mirroring_config_keeps_the_mounted_directory(tmp_path: Path) -> None:
    source, target = tmp_path / "source", tmp_path / "target"
    (source / "courier").mkdir(parents=True)
    (source / "kratos.yml").write_text("new")
    (source / "courier" / "body.gotmpl").write_text("hello")
    (target / "old").mkdir(parents=True)
    (target / "kratos.yml").write_text("old")
    (target / "gone.json").write_text("{}")
    mounted = target.stat().st_ino
    tier.mirror(source, target)
    assert target.stat().st_ino == mounted
    assert sorted(p.name for p in target.iterdir()) == ["courier", "kratos.yml"]
    assert (target / "kratos.yml").read_text() == "new"
    assert (target / "courier" / "body.gotmpl").read_text() == "hello"


@pytest.mark.parametrize("command", ["hold", "up"])
def test_a_tier_service_that_stopped_is_started_again(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, command: str
) -> None:
    _tier_at(monkeypatch, tmp_path)
    made: list[str] = []
    monkeypatch.setattr(tier, "fingerprint", lambda: {"migrations": "head"})
    monkeypatch.setattr(tier, "recorded", lambda: {"migrations": "head"})
    monkeypatch.setattr(tier, "running", lambda: set(tier.SERVICES) - {"s3"})
    monkeypatch.setattr(tier, "healthy", lambda: True)
    monkeypatch.setattr(tier, "start", lambda: made.append("start"))
    monkeypatch.setattr(tier, "destroy", lambda: made.append("destroy"))
    if command == "hold":
        with tier.hold():
            assert made == ["start"]
    else:
        monkeypatch.setattr(sys, "argv", ["tier", "up"])
        tier.main()
    assert made == ["start"]


@pytest.mark.parametrize(("shared", "calls"), [(False, ["refresh"]), (True, ["refresh", "wait"])])
def test_a_scripts_only_change_is_swapped_in_without_a_rebuild(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, shared: bool, calls: list[str]
) -> None:
    _tier_at(monkeypatch, tmp_path)
    made: list[str] = []
    built = {"migrations": "head", "scripts": "old"}

    def refresh() -> None:
        made.append("refresh")
        built["scripts"] = "new"

    monkeypatch.setattr(tier, "fingerprint", lambda: {"migrations": "head", "scripts": "new"})
    monkeypatch.setattr(tier, "recorded", lambda: dict(built))
    monkeypatch.setattr(tier, "running", lambda: set(tier.SERVICES))
    monkeypatch.setattr(tier, "healthy", lambda: True)
    monkeypatch.setattr(tier, "refresh_scripts", refresh)
    monkeypatch.setattr(tier, "wait_healthy", lambda _seconds=120: made.append("wait"))
    monkeypatch.setattr(tier, "start", lambda: made.append("start"))
    monkeypatch.setattr(tier, "destroy", lambda: made.append("destroy"))
    with (tmp_path / "tier.lock").open("a") as other:
        if shared:
            fcntl.flock(other, fcntl.LOCK_SH)
        with tier.hold():
            assert made == calls


def test_tier_up_swaps_a_scripts_only_change_without_a_rebuild(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _tier_at(monkeypatch, tmp_path)
    made: list[str] = []
    built = {"migrations": "head", "scripts": "old"}

    def refresh() -> None:
        made.append("refresh")
        built["scripts"] = "new"

    monkeypatch.setattr(tier, "fingerprint", lambda: {"migrations": "head", "scripts": "new"})
    monkeypatch.setattr(tier, "recorded", lambda: dict(built))
    monkeypatch.setattr(tier, "running", lambda: set(tier.SERVICES))
    monkeypatch.setattr(tier, "healthy", lambda: True)
    monkeypatch.setattr(tier, "refresh_scripts", refresh)
    monkeypatch.setattr(tier, "start", lambda: made.append("start"))
    monkeypatch.setattr(tier, "destroy", lambda: made.append("destroy"))
    monkeypatch.setattr(sys, "argv", ["tier", "up"])
    tier.main()
    assert made == ["refresh"]


@contextmanager
def _serving(handler: type[BaseHTTPRequestHandler]) -> Iterator[str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_the_relay_hands_auth_mail_hooks_and_key_fetches_to_the_runs_that_own_them(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(tier_relay, "RUNS", tmp_path)
    received: list[tuple[str, str | None, str | None, str | None, bytes]] = []
    status = [201]

    class Api(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            headers = (self.headers["X-Webhook-Secret"], self.headers["Content-Type"])
            received.append((self.path, *headers, self.headers["Authorization"], body))
            self.send_response(status[0])
            self.send_header("Content-Length", "8")
            self.end_headers()
            self.wfile.write(b"answered")

        def do_GET(self) -> None:
            body = json.dumps({"keys": [{"kid": "run-key"}]}).encode()
            self.send_response(200 if self.path == "/sync/keys" else 404)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    handler = cast(type[BaseHTTPRequestHandler], tier_relay.Relay)
    with _serving(Api) as api, _serving(handler) as url:
        (tmp_path / "0420.json").write_text(json.dumps({"api": api, "keys": True}))
        (tmp_path / "0421.json").write_text(json.dumps({"api": api, "keys": False}))
        (tmp_path / "0422.json").write_text(json.dumps({"api": "http://127.0.0.1:1", "keys": True}))
        (tmp_path / "0423.json").write_text("{")
        body = json.dumps({"to": "pat+0420@example.ca", "template_type": "verification"})
        headers = {"X-Webhook-Secret": "courier-secret", "Content-Type": "application/json"}

        def courier(content: str) -> httpx.Response:
            return httpx.post(
                f"{url}/courier",
                content=content,
                headers={**headers, "Authorization": "Bearer kept-back"},
            )

        delivered = courier(body)
        assert (delivered.status_code, delivered.content) == (201, b"answered")
        assert received == [
            (
                "/webhooks/auth-email",
                "courier-secret",
                "application/json",
                None,
                body.encode(),
            )
        ]
        status[0] = 503
        assert (courier(body).status_code, len(received)) == (503, 2)
        for stranger in ("pat+9999@example.ca", "pat@example.ca", "pat+0423@example.ca"):
            assert courier(json.dumps({"to": stranger})).status_code == 202
        assert courier("not json").status_code == 400
        assert courier("[]").status_code == 400
        assert courier(json.dumps({"subject": "no recipient"})).status_code == 400
        assert courier(json.dumps({"to": "pat+0422@example.ca"})).status_code == 502
        assert len(received) == 2
        status[0] = 200
        hook = json.dumps({"identity_id": "id-1", "email": "pat+0420@example.ca"})
        password = httpx.post(f"{url}/password", content=hook, headers=headers)
        assert (password.status_code, received[-1][0]) == (200, "/webhooks/auth-password")
        assert received[-1][1] == "courier-secret" and received[-1][4] == hook.encode()
        for path, stray in (("/password", {"to": "pat+0420@example.ca"}), ("/other", {})):
            assert httpx.post(f"{url}{path}", content=json.dumps(stray)).status_code in (400, 404)
        assert len(received) == 3
        assert httpx.get(f"{url}/keys").json() == {"keys": [{"kid": "run-key"}]}
        assert httpx.get(f"{url}/health").status_code == 200
        assert httpx.get(f"{url}/elsewhere").status_code == 404


def _widgets() -> Table:
    return Table(
        "widgets",
        MetaData(),
        Column("id", String, primary_key=True),
        Column("business_id", String),
        Column("code", String, unique=True),
        Column("kind", String),
        Column("size", Integer),
        Column("contact", String),
        Column("label", String),
        Column("notes", String),
        Column("tags", ARRAY(String)),
        UniqueConstraint("kind", "size"),
        UniqueConstraint("contact", "label"),
        UniqueConstraint("business_id", "label"),
        CheckConstraint("kind IN ('a', 'b')"),
    )


def test_the_renamer_moves_ids_emails_and_globally_unique_values_into_the_namespace() -> None:
    renamer = Renamer(
        "0420", ["bz_birchbark", "cl_pat", "us_owner"], {"old-login": str(UUID(int=7))}
    )
    assert renamer.text('{"client_id": "cl_pat", "by": "us_owner"} bz_birchbarkish') == (
        '{"client_id": "cl_pat_0420", "by": "us_owner_0420"} bz_birchbarkish'
    )
    assert renamer.text("Pat <pat@birchbark.ca>, also ops+cc@mail.birchbark.ca") == (
        "Pat <pat+0420@birchbark.ca>, also ops+cc+0420@mail.birchbark.ca"
    )
    assert renamer.value("businesses", "slug", "birchbark") == "birchbark-0420"
    assert renamer.value("businesses", "sms_number", "+16045550123") == "+16040420123"
    assert renamer.value("users", "identity_id", "old-login") == UUID(int=7)
    assert renamer.value("files", "s3_key", "bz_birchbark/cl_pat.png") == "bz_birchbark/cl_pat.png"
    assert renamer.value("clients", "notes", None) is None
    assert renamer.value("clients", "tags", ["cl_pat", 3]) == ["cl_pat_0420", 3]
    row = renamer.row(
        _widgets(),
        ["cl_pat", "bz_birchbark", "SPRING", "a", 2, "pat@birchbark.ca", "Front", "x", ["vip"]],
    )
    assert row == (
        "cl_pat_0420",
        "bz_birchbark_0420",
        "SPRING_0420",
        "a",
        2,
        "pat+0420@birchbark.ca",
        "Front",
        "x",
        ["vip"],
    )
    nothing = renamer.row(_widgets(), ["w", "b", None, "b", 1, "front desk", "Front", "y", []])
    assert nothing == ("w", "b", None, "b", 1, "front desk_0420", "Front", "y", [])


def native_junit(*cases: tuple[str, str, str]) -> str:
    rows = "".join(
        f'<testcase name="{name}" status="{status}">{child}</testcase>'
        for name, status, child in cases
    )
    return f"<testsuites><testsuite>{rows}</testsuite></testsuites>"


@pytest.mark.parametrize(
    "failure", ["missing", "failed", "error_child", "skipped_child", "repeated", "empty"]
)
def test_native_evidence_cannot_certify_missing_or_unclean_flows(failure: str) -> None:
    passed = ("NATIVE-CRM-01 client lifecycle", "SUCCESS", "")
    validate_native_evidence(native_junit(passed), ["NATIVE-CRM-01"])
    tagged = (
        "NATIVE-IOS-02 offline record",
        "SUCCESS",
        '<properties><property name="tags" value="lane"/></properties>',
    )
    validate_native_evidence(native_junit(passed, tagged), ["NATIVE-CRM-01", "NATIVE-IOS-02"])
    required = ["NATIVE-CRM-01"]
    cases = [passed]
    if failure == "missing":
        required.append("NATIVE-IOS-01")
    elif failure == "failed":
        cases = [("NATIVE-CRM-01 client lifecycle", "ERROR", "")]
    elif failure == "error_child":
        cases = [("NATIVE-CRM-01 client lifecycle", "SUCCESS", "<failure>stalled</failure>")]
    elif failure == "skipped_child":
        cases = [("NATIVE-CRM-01 client lifecycle", "SUCCESS", "<skipped/>")]
    elif failure == "repeated":
        cases = [passed, passed]
    else:
        cases = []
    with pytest.raises(ValueError):
        validate_native_evidence(native_junit(*cases), required)


def test_the_ports_a_run_picks_together_are_all_different() -> None:
    assert len(set(run_stack.free_ports(50))) == 50


def test_the_native_link_forwards_until_it_is_cut_and_again_once_restored() -> None:
    with socket.socket() as upstream:
        upstream.bind(("127.0.0.1", 0))
        upstream.listen()
        listen = run_stack.free_ports(1)[0]
        link = native.NativeLink({listen: upstream.getsockname()[1]})
        try:
            link.online()
            with socket.create_connection(("127.0.0.1", listen), timeout=5) as app:
                served, _ = upstream.accept()
                with served:
                    app.sendall(b"ping")
                    assert served.recv(4) == b"ping"
                    link.offline()
                    assert app.recv(4) == b""
            with pytest.raises(ConnectionRefusedError):
                socket.create_connection(("127.0.0.1", listen), timeout=5)
            link.online()
            with socket.create_connection(("127.0.0.1", listen), timeout=5) as app:
                served, _ = upstream.accept()
                with served:
                    served.sendall(b"pong")
                    assert app.recv(4) == b"pong"
        finally:
            link.close()


def test_ci_builds_the_android_app_with_the_native_lanes_own_addresses() -> None:
    workflow = (functional.ROOT / ".github" / "workflows" / "ci.yml").read_text()
    build = workflow[workflow.index("  android-build:") : workflow.index("  android:")]
    assert 'native_urls("android").items()' in build and '>> "$GITHUB_ENV"' in build
    config = (native.MOBILE / "app.config.ts").read_text()
    for name, value in native.native_urls("android").items():
        assert f"env.{name}" in config
        assert value not in build


def test_a_snapshot_serves_its_own_instant_or_a_real_time_run_while_fresh_that_day() -> None:
    # noon in Vancouver
    made = datetime(2026, 10, 1, 19, 0, tzinfo=UTC)
    assert snapshot.usable(made, made, made + timedelta(days=2))
    assert not snapshot.usable(made, made + timedelta(seconds=1), made)
    assert snapshot.usable(made, None, made + snapshot.FRESH)
    assert not snapshot.usable(made, None, made + snapshot.FRESH + timedelta(seconds=1))
    assert not snapshot.usable(made, None, made - timedelta(seconds=1))
    # five to midnight in Vancouver: ten minutes later is another day there
    late = datetime(2026, 10, 2, 6, 55, tzinfo=UTC)
    assert not snapshot.usable(late, None, late + timedelta(minutes=10))


async def test_a_run_reuses_a_fitting_snapshot_and_seeds_only_when_none_fits(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    moment = [datetime(2026, 10, 1, 19, 0, tzinfo=UTC)]
    seeded: list[datetime] = []

    async def build(directory: Path, as_of: datetime) -> snapshot.Snapshot:
        seeded.append(as_of)
        stem = directory / f"{snapshot.inputs()}-{len(seeded)}"
        stem.with_suffix(".dump").write_bytes(b"dump")
        stem.with_suffix(".json").write_text(json.dumps({"as_of": as_of.isoformat()}))
        return snapshot.Snapshot(stem.with_suffix(".dump"), as_of)

    monkeypatch.setattr(snapshot, "SNAPSHOTS", tmp_path)
    monkeypatch.setattr(snapshot.clock, "wall", lambda: moment[0])
    monkeypatch.setattr(snapshot, "build", build)
    # another seed's snapshot, and one whose dump never finished, are never restored
    (tmp_path / "0123456789abcdef-1.json").write_text(json.dumps({"as_of": moment[0].isoformat()}))
    (tmp_path / f"{snapshot.inputs()}-partial.json").write_text(
        json.dumps({"as_of": moment[0].isoformat()})
    )
    fresh = await snapshot.ensure(None)
    assert seeded == [moment[0]]
    moment[0] += timedelta(minutes=10)
    assert await snapshot.ensure(None) == fresh
    quarter = datetime(2026, 7, 1, 19, 0, tzinfo=UTC)
    filing = await snapshot.ensure(quarter)
    assert (filing.as_of, len(seeded)) == (quarter, 2)
    assert await snapshot.ensure(quarter) == filing
    moment[0] += timedelta(minutes=10)
    assert (await snapshot.ensure(None)).as_of == moment[0]
    assert len(seeded) == 3


def test_only_the_newest_snapshots_are_kept(tmp_path: Path) -> None:
    for index in range(snapshot.KEPT + 2):
        dump = tmp_path / f"seed-{index}.dump"
        dump.write_bytes(b"dump")
        dump.with_suffix(".json").write_text("{}")
        os.utime(dump, (1_000 + index, 1_000 + index))
    snapshot.prune(tmp_path)
    kept = sorted(int(path.stem.split("-")[1]) for path in tmp_path.glob("*.dump"))
    assert kept == list(range(2, snapshot.KEPT + 2))
    assert not (tmp_path / "seed-0.json").exists()


def test_bundles_are_built_once_per_source_and_older_ones_pruned(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    key = ["a" * 16]
    built: list[str] = []

    def build(command: list[str], **_: object) -> subprocess.CompletedProcess[bytes]:
        out = Path(command[command.index("--outDir") + 1])
        out.mkdir(parents=True)
        (out / "index.html").write_text(command[2])
        built.append(command[2])
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(builds, "BUILDS", tmp_path)
    monkeypatch.setattr(builds, "bundle_sources", lambda: key[0])
    monkeypatch.setattr(builds.subprocess, "run", build)
    first = builds.ensure_builds()
    assert built == list(builds.BUNDLES)
    assert first["web"] == tmp_path / f"web-{key[0]}"
    assert builds.ensure_builds() == first
    assert len(built) == len(builds.BUNDLES)
    for letter in "bcd":
        key[0] = letter * 16
        builds.ensure_builds()
    kept = sorted(path.name for path in tmp_path.glob("web-*"))
    assert kept == [f"web-{letter * 16}" for letter in "bcd"]


def test_a_run_previews_its_own_copy_that_pruning_leaves_alone(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    key = ["a" * 16]

    def build(command: list[str], **_: object) -> subprocess.CompletedProcess[bytes]:
        out = Path(command[command.index("--outDir") + 1])
        out.mkdir(parents=True)
        (out / "index.html").write_text(command[2])
        return subprocess.CompletedProcess(command, 0)

    shared, run = tmp_path / "shared", tmp_path / "run"
    monkeypatch.setattr(builds, "BUILDS", shared)
    monkeypatch.setattr(builds, "bundle_sources", lambda: key[0])
    monkeypatch.setattr(builds.subprocess, "run", build)
    previewed = builds.ensure_builds(into=run)
    assert previewed == {app: run / app for app in builds.BUNDLES}
    for letter in "bcde":
        key[0] = letter * 16
        builds.ensure_builds()
    assert not (shared / f"web-{'a' * 16}").exists()
    assert (previewed["web"] / "index.html").read_text() == "web"


def test_bundle_sources_follow_the_app_code_and_not_its_tests(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def write(name: str, text: str) -> None:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    monkeypatch.setattr(builds, "ROOT", tmp_path)
    write("frontend/apps/web/src/main.tsx", "render();")
    before = builds.bundle_sources()
    write("frontend/apps/web/e2e/clients.e2e.ts", "test();")
    write("frontend/apps/web/src/format.test.ts", "test();")
    write("frontend/apps/web/playwright.config.ts", "export default {};")
    write("frontend/apps/mobile/src/main.tsx", "render();")
    write("frontend/apps/site/src/main.tsx", "render();")
    assert builds.bundle_sources() == before
    write("frontend/apps/web/src/main.tsx", "render(app);")
    assert builds.bundle_sources() != before


def test_a_digest_leaves_out_bytecode(tmp_path: Path) -> None:
    (tmp_path / "versions").mkdir()
    (tmp_path / "versions" / "cb0001.py").write_text("upgrade()")
    before = tier.digest(tmp_path)
    (tmp_path / "versions" / "__pycache__").mkdir()
    (tmp_path / "versions" / "__pycache__" / "cb0001.cpython-314.pyc").write_bytes(b"\x00")
    assert tier.digest(tmp_path) == before
    (tmp_path / "versions" / "cb0001.py").write_text("upgrade(); downgrade()")
    assert tier.digest(tmp_path) != before


def test_a_pool_pair_names_its_accounts_and_its_own_lease(tmp_path: Path) -> None:
    leased = stripe_pool.pair("ci-3")
    assert leased["STRIPE_TEST_CONNECTED_ACCOUNT"] != leased["STRIPE_TEST_OTHER_ACCOUNT"]
    assert leased["STRIPE_TEST_PLATFORM"].startswith("acct_")
    assert stripe_pool.lease_file("ci-3", tmp_path) != stripe_pool.lease_file("ci-4", tmp_path)
    assert stripe_pool.lease_file("local", tmp_path).name == "stripe-qa.lock"
    with pytest.raises(ValueError):
        stripe_pool.pair("ci-99")
    with pytest.raises(ValueError):
        stripe_pool.checked("staging")


def test_a_hosted_run_on_environment_credentials_must_lease_a_pool_pair(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="leases a pool pair"):
        stripe_lane.stack_credentials("unused", tmp_path, tmp_path, "environment")
    with pytest.raises(ValueError, match="needs the pool pair"):
        stripe_recovery.recovery_credentials("environment", "unused", tmp_path)


def test_recovery_on_environment_credentials_reads_the_pairs_accounts(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("STRIPE_TEST_SECRET_KEY", "sk_test_pool")
    env = stripe_recovery.recovery_credentials("environment", "unused", tmp_path, "ci-2")
    assert env == stripe_pool.pair("ci-2") | {"STRIPE_TEST_SECRET_KEY": "sk_test_pool"}


def test_every_pool_pair_names_distinct_accounts() -> None:
    accounts = [
        account
        for name in stripe_pool.pairs()
        for account in (
            stripe_pool.pair(name)["STRIPE_TEST_CONNECTED_ACCOUNT"],
            stripe_pool.pair(name)["STRIPE_TEST_OTHER_ACCOUNT"],
        )
    ]
    assert len(stripe_pool.pairs()) == 6
    assert len(accounts) == len(set(accounts))


def test_a_recorded_event_shape_merges_what_each_event_sends() -> None:
    first = stripe_shapes.shape({"id": "re_1", "failure_reason": None, "charge": {"id": "ch_1"}})
    second = stripe_shapes.shape({"id": "re_2", "failure_reason": "lost_card", "amount": 50})
    assert stripe_shapes.merge(first, second) == {
        "amount": "integer",
        "charge": {"id": "string"},
        "failure_reason": "string",
        "id": "string",
    }


def test_a_fake_event_is_checked_against_the_real_shape() -> None:
    real = stripe_shapes.shape(
        {"id": "pi_1", "amount": 2000, "metadata": {}, "charges": [{"id": "ch_1"}]}
    )
    assert stripe_shapes.differences({"id": "pi_1", "amount": None}, real) == []
    assert stripe_shapes.differences({"metadata": {"invoice_id": "inv_1"}}, real) == []
    assert stripe_shapes.differences({"id": "pi_1", "amount_paid": 5}, real) == [
        ".amount_paid: real Stripe doesn't send this field"
    ]
    assert stripe_shapes.differences({"amount": "20.00", "charges": [{"id": 1}]}, real) == [
        ".amount: real Stripe sends integer, the fake sends string",
        ".charges[].id: real Stripe sends string, the fake sends integer",
    ]


def test_a_recording_names_what_real_stripe_stopped_sending() -> None:
    committed = stripe_shapes.shape({"id": "po_1", "arrival_date": 1, "trace": {"status": "x"}})
    fresh = stripe_shapes.shape({"id": "po_2", "arrival_date": "2026-10-30", "trace": "x"})
    assert stripe_shapes.removed(committed, fresh) == [
        ".arrival_date: no longer sent as integer",
        ".trace: was an object, now string",
    ]
    assert stripe_shapes.removed(
        committed, stripe_shapes.shape({"id": "po_3", "arrival_date": 2})
    ) == [".trace: no longer sent"]


def test_a_run_leases_a_distinct_pair_for_each_real_stripe_job() -> None:
    for run in range(1, 40):
        planned = stripe_plan.plan(run, browser=True)
        shards = cast(list[dict[str, str]], planned["browser"])
        assert [shard["name"] for shard in shards] == [
            "browser (1/3)",
            "browser (2/3)",
            "browser (3/3)",
        ]
        leased = [cast(str, planned["api"]), *(shard["pair"] for shard in shards)]
        assert len(set(leased)) == 4
        assert set(leased) <= set(stripe_pool.pairs())
    assert stripe_plan.plan(7, browser=False)["browser"] == []
    assert stripe_plan.plan(7, browser=True, ready=False) == {"api": "", "browser": []}


@pytest.mark.parametrize(
    ("path", "runs"),
    [
        ("frontend/apps/web/src/components/SaleTicket.tsx", True),
        ("frontend/apps/web/e2e/support/pos.ts", True),
        ("backend/src/clientbridge/services/ledger.py", True),
        ("backend/src/clientbridge/services/plans.py", True),
        ("backend/e2e/merchant.py", True),
        ("backend/src/clientbridge/services/playbooks.py", True),
        ("backend/src/clientbridge/services/proposals.py", True),
        ("backend/src/clientbridge/services/assistant.py", True),
        ("backend/e2e/model.py", True),
        ("backend/e2e/model_scenarios.json", True),
        (".github/workflows/e2e-stripe.yml", True),
        ("frontend/apps/mobile/src/screens/Today.tsx", False),
        ("backend/src/clientbridge/services/messaging.py", False),
        (".docs/engineering.md", False),
    ],
)
def test_the_browser_lane_runs_when_its_screens_or_payments_change(path: str, runs: bool) -> None:
    assert stripe_plan.touches_browser_lane([path]) is runs


def test_the_stripe_lane_worker_runs_production_jobs_but_the_event_repairs() -> None:
    from arq.cron import CronJob
    from arq.worker import get_kwargs

    from clientbridge.tasks.worker import WorkerSettings

    def names(jobs: object) -> set[str]:
        assert isinstance(jobs, list)
        return {job.name for job in cast(list[object], jobs) if isinstance(job, CronJob)}

    lane, production = get_kwargs(LANE_WORKER), get_kwargs(dict(vars(WorkerSettings)))
    assert {k: v for k, v in lane.items() if k != "cron_jobs"} == {
        k: v for k, v in production.items() if k != "cron_jobs"
    }
    assert lane["redis_settings"] is WorkerSettings.redis_settings
    dropped = names(production["cron_jobs"]) - names(lane["cron_jobs"])
    assert dropped == {"cron:reconcile_ledger", "cron:replay_missed_events"}
    assert f"cron:{run_stack.PROBE_JOB}" in names(lane["cron_jobs"])
    assert stripe_lane.STRIPE_WORKER == "e2e.stripe_worker.LANE_WORKER"
