"""Health probes, error envelope, security headers, CORS and body size limits."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient
from redis import Redis

from tests.integration.conftest import register
from via_api.main import create_app
from via_api.middleware import MAX_AUTH_BODY_BYTES, MAX_BODY_BYTES
from via_api.redis_client import get_redis


def test_liveness(client):
    resp = client.get("/api/v1/health")
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "version": "0.1.0"}


def test_readiness_checks_database_migrations_redis_and_storage(client):
    resp = client.get("/api/v1/health/ready")
    assert resp.status_code == 200, resp.json()
    body = resp.json()
    assert body["status"] == "ok"
    assert set(body["checks"]) == {"database", "redis", "storage"}
    from alembic.script import ScriptDirectory

    from via_api.db import alembic_config

    head = ScriptDirectory.from_config(alembic_config("postgresql://unused")).get_current_head()
    assert body["checks"]["database"]["detail"] == f"migrations at {head}"
    assert head == "0012"  # update when adding a migration (keeps this test honest)
    assert all(c["status"] == "ok" for c in body["checks"].values())


def test_readiness_reports_503_when_redis_is_down(client, app):
    app.dependency_overrides[get_redis] = lambda: Redis.from_url("redis://127.0.0.1:1/0", socket_connect_timeout=0.5)
    resp = client.get("/api/v1/health/ready")
    assert resp.status_code == 503
    body = resp.json()
    assert body["status"] == "error"
    assert body["checks"]["redis"]["status"] == "error"
    assert body["checks"]["redis"]["detail"] == "ConnectionError"  # class name only, no host details
    assert body["checks"]["database"]["status"] == "ok"


def test_error_envelope_and_request_id(client):
    resp = client.get("/api/v1/does-not-exist", headers={"X-Request-ID": "test-request-0001"})
    assert resp.status_code == 404
    assert resp.headers["x-request-id"] == "test-request-0001"
    assert resp.json() == {
        "error": {"code": "not_found", "message": "Not Found", "details": None, "request_id": "test-request-0001"}
    }


def test_untrusted_request_ids_are_replaced(client):
    resp = client.get("/api/v1/health", headers={"X-Request-ID": "<script>"})
    assert resp.headers["x-request-id"] != "<script>"


def test_method_not_allowed_uses_envelope(client):
    resp = client.post("/api/v1/health")
    assert resp.status_code == 405
    assert resp.json()["error"]["code"] == "method_not_allowed"


def test_security_headers(client):
    resp = client.get("/api/v1/health")
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["x-frame-options"] == "DENY"
    assert resp.headers["cache-control"] == "no-store"


def test_cors_allows_only_configured_origins(client):
    ok = client.options(
        "/api/v1/health", headers={"Origin": "http://localhost:3000", "Access-Control-Request-Method": "GET"}
    )
    assert ok.headers.get("access-control-allow-origin") == "http://localhost:3000"
    bad = client.options(
        "/api/v1/health", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"}
    )
    assert "access-control-allow-origin" not in bad.headers


def test_unhandled_errors_do_not_leak_details(settings):
    app = create_app(settings)

    @app.get("/api/v1/_boom")
    def boom() -> None:
        raise RuntimeError("secret internal detail")

    resp = TestClient(app, raise_server_exceptions=False).get("/api/v1/_boom")
    assert resp.status_code == 500
    assert resp.json()["error"]["code"] == "internal_error"
    assert "secret" not in resp.text


@pytest.mark.parametrize(
    ("path", "limit"), [("/api/v1/auth/login", MAX_AUTH_BODY_BYTES), ("/api/v1/projects", MAX_BODY_BYTES)]
)
def test_oversized_bodies_are_refused_before_they_are_parsed(client, path, limit):
    headers = {"Content-Type": "application/json", "X-Request-ID": "test-request-0002"}
    known = client.post(path, content=b"x" * (limit + 1), headers=headers)
    unknown = client.post(path, content=iter([b"x" * (limit + 1)]), headers=headers)
    assert "content-length" in known.request.headers and "content-length" not in unknown.request.headers
    for resp in (known, unknown):
        assert resp.status_code == 413
        error = resp.json()["error"]
        assert (error["code"], error["request_id"]) == ("payload_too_large", "test-request-0002")
    # One byte less is parsed (and isn't JSON).
    assert client.post(path, content=b"x" * limit, headers=headers).json()["error"]["code"] == "validation_error"


def test_a_refused_request_has_no_effect(client):
    """Signing out reads no body, so only the check before the route can stop it."""
    register(client, "big@example.com")
    assert client.post("/api/v1/auth/logout", content=b"x" * (MAX_AUTH_BODY_BYTES + 1)).status_code == 413
    assert client.get("/api/v1/auth/me").status_code == 200


def test_a_body_without_content_length_is_only_read_up_to_the_limit(app):
    """The test client hands over a body in one piece; a server does it as the bytes arrive, like here."""
    chunk, reads, sent = b"x" * 1024, 0, []

    async def receive():
        nonlocal reads
        reads += 1
        return {"type": "http.request", "body": chunk, "more_body": reads < 1000}

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "POST", "path": "/api/v1/auth/login", "query_string": b"",
             "headers": [(b"content-type", b"application/json"), (b"x-via-request", b"1")]}  # fmt: skip
    asyncio.run(app(scope, receive, send))
    assert sent[0]["status"] == 413
    assert reads == MAX_AUTH_BODY_BYTES // len(chunk) + 1


def test_openapi_lists_versioned_routes(client):
    paths = client.get("/api/openapi.json").json()["paths"]
    assert "/api/v1/health" in paths and "/api/v1/health/ready" in paths
