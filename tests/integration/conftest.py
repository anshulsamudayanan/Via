from __future__ import annotations

import io
import json
import threading
import uuid
import zipfile
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from alembic import command
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine, text
from sqlalchemy.orm import Session, sessionmaker

from tests.conftest import require_env
from via_api.config import Settings, StorageBackendName, get_settings
from via_api.db import alembic_config, get_db
from via_api.deps import get_email_sender, get_job_queue
from via_api.eda import COUNTED, fill_zones, kicad_drc_input, open_board, open_revision
from via_api.emails import MemoryEmailSender
from via_api.main import create_app
from via_api.parsing.importer import process_revision
from via_api.parsing.sandbox import SandboxLimits
from via_api.redis_client import get_redis
from via_api.services import draft_jobs
from via_api.services.analysis import process_analysis
from via_api.storage import LocalStorage, get_storage
from via_pcb.adapters.kicad import KiCadAdapter

FIXTURES = Path(__file__).resolve().parents[1] / "engineering" / "fixtures"
REPORT = json.loads((FIXTURES / "via_reference_v8.kicad_drc.json").read_text())


def reset_schema(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(text("DROP SCHEMA public CASCADE"))
        conn.execute(text("CREATE SCHEMA public"))


@pytest.fixture(scope="session")
def database_url() -> str:
    return require_env("VIA_TEST_DATABASE_URL")


@pytest.fixture(scope="session")
def migrated_engine(database_url: str) -> Iterator[Engine]:
    """A database migrated to head once per session (schema reset first)."""
    engine = create_engine(database_url)
    reset_schema(engine)
    command.upgrade(alembic_config(database_url), "head")
    yield engine
    engine.dispose()


@pytest.fixture
def db(migrated_engine: Engine) -> Iterator[Session]:
    """A session whose work is rolled back after each test."""
    conn = migrated_engine.connect()
    trans = conn.begin()
    # As via_api.db makes them: a request that reads what it hasn't flushed must fail here too.
    session = sessionmaker(bind=conn, join_transaction_mode="create_savepoint", autoflush=False)()
    try:
        yield session
    finally:
        session.close()
        trans.rollback()
        conn.close()


@pytest.fixture
def settings(database_url: str, tmp_path: Path) -> Settings:
    return Settings(
        env="test",
        database_url=database_url,
        redis_url=require_env("VIA_TEST_REDIS_URL"),
        storage_backend=StorageBackendName.LOCAL,
        local_storage_path=tmp_path / "storage",
        cors_origins=["http://localhost:3000"],
    )


@pytest.fixture
def test_redis(settings: Settings):
    from redis import Redis

    redis = Redis.from_url(settings.redis_url, socket_connect_timeout=2)
    redis.flushdb()  # fresh rate-limit counters for every test (dedicated test DB index)
    return redis


@pytest.fixture
def mailer() -> MemoryEmailSender:
    return MemoryEmailSender()


class InlineQueue:
    """Runs import jobs synchronously in the request (tests only), with the real sandbox."""

    def __init__(self, db: Session, storage_root: Path, settings: Settings | None = None) -> None:
        self.db = db
        self.storage_root = storage_root
        self.settings = settings
        self.enqueued: list[uuid.UUID] = []
        self.attempts: list[int] = []
        self.analyses: list[tuple[uuid.UUID, int]] = []
        self.optimizations: list[tuple[uuid.UUID, int]] = []
        self.exports: list[tuple[uuid.UUID, int]] = []
        self.answers: dict[str, bytes] = {}
        self.alive: set[str] = set()  # job ids reported as still queued/running
        self.run = True
        self.fail = False

    def enqueue_import(self, revision_id: uuid.UUID, attempt: int = 1) -> None:
        if self.fail:
            raise ConnectionError("queue down")
        self.enqueued.append(revision_id)
        self.attempts.append(attempt)
        if self.run:
            from via_api.services import conversion

            storage, limits = LocalStorage(self.storage_root), SandboxLimits(timeout_seconds=30, memory_bytes=1024**3)
            revision = process_revision(
                self.db, storage, revision_id, limits, attempt=attempt,
                convert=lambda made: conversion.make_file(self.db, storage, made, self.settings, limits),
            )  # fmt: skip
            if revision is not None and self.settings is not None:
                open_revision(self.db, storage, revision, self.settings, limits)

    def enqueue_analysis(self, run_id: uuid.UUID, attempt: int = 1) -> None:
        if self.fail:
            raise ConnectionError("queue down")
        self.analyses.append((run_id, attempt))
        if self.run:
            storage = LocalStorage(self.storage_root)
            process_analysis(
                self.db,
                storage,
                run_id,
                reimport=lambda rid: process_revision(
                    self.db, storage, rid, SandboxLimits(timeout_seconds=30, memory_bytes=1024**3)
                ),
                drc=(
                    (
                        lambda rev: kicad_drc_input(
                            self.db,
                            storage,
                            rev,
                            self.settings,
                            SandboxLimits(timeout_seconds=30, memory_bytes=1024**3),
                        )
                    )
                    if self.settings is not None and self.settings.eda_url
                    else None
                ),
                attempt=attempt,
            )

    def enqueue_optimization(self, run_id: uuid.UUID, attempt: int = 1) -> None:
        if self.fail:
            raise ConnectionError("queue down")
        self.optimizations.append((run_id, attempt))
        if self.run:
            from via_api.services import optimizer

            storage = LocalStorage(self.storage_root)
            optimizer.process(
                self.db,
                storage,
                run_id,
                reimport=lambda rid: process_revision(
                    self.db, storage, rid, SandboxLimits(timeout_seconds=30, memory_bytes=1024**3)
                ),
                attempt=attempt,
            )

    def enqueue_export(self, run_id: uuid.UUID, attempt: int = 1) -> None:
        if self.fail:
            raise ConnectionError("queue down")
        self.exports.append((run_id, attempt))
        if self.run:
            from via_api.services import changes

            storage = LocalStorage(self.storage_root)
            limits = SandboxLimits(timeout_seconds=60, memory_bytes=1024**3)
            run = changes.process_export(
                self.db,
                storage,
                run_id,
                limits,
                import_revision=lambda rid: process_revision(self.db, storage, rid, limits),
                fill=lambda data, filename: fill_zones(data, filename, self.settings, limits),
                open_board=lambda data, filename: open_board(data, filename, self.settings, limits),
                attempt=attempt,
            )
            follow_up = (run.result_summary or {}).get("follow_up_analysis_run_id") if run else None
            if follow_up:
                self.enqueue_analysis(uuid.UUID(follow_up))

    def enqueue_draft(self, job_id: str, kind: str, revision_id: uuid.UUID, changes: list[dict], request: dict) -> None:
        if self.fail:
            raise ConnectionError("queue down")
        limits = SandboxLimits(timeout_seconds=60, memory_bytes=1024**3)
        storage = LocalStorage(self.storage_root)
        self.answers[job_id] = draft_jobs.run(
            kind, self.db, storage, revision_id, changes, request, self.settings, limits,
            lambda rid: process_revision(self.db, storage, rid, limits),
        )  # fmt: skip

    def job_alive(self, job_id: str) -> bool:
        return job_id in self.alive

    def job_result(self, job_id: str) -> bytes | None:
        return self.answers.get(job_id)


#: What the real service says when it doesn't do what it is asked. "older": an image that can't do it yet.
REFUSALS = {
    "busy": (503, b'{"ok": false, "error": {"code": "busy", "message": "KiCad is busy; retry later."}}'),
    "older": (404, b'{"error": "not_found"}'),
}


@pytest.fixture
def fake_eda(settings):
    """Stands in for the KiCad service: a real KiCad report for the reference board, "copper" that goes right up to
    the outline of each zone, and of a board that it opens the counts that VIA has too. The list gets every bundle it
    was sent, except those it only opened: ``behaviour["open"]`` is called with them, and can answer something else."""
    received: list[dict[str, bytes]] = []
    behaviour = {"mode": "ok", "open": lambda files, counts: {"opens": True, "counts": counts}}

    def path(zone):
        return [round(v * 1_000_000) for p in zone.outline for v in (p.x, p.y)]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # quiet
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            with zipfile.ZipFile(io.BytesIO(body)) as zf:
                files = {n: zf.read(n) for n in zf.namelist()}
            if self.path != "/open":
                received.append(files)
            if behaviour["mode"] == "fail":
                payload = {
                    "ok": False,
                    "error": {"code": "drc_failed", "message": "KiCad couldn't load or check this board."},
                }
            elif behaviour["mode"] in REFUSALS:
                status, answer = REFUSALS[behaviour["mode"]]
                self.send_response(status)
                self.end_headers()
                self.wfile.write(answer)
                return
            else:
                rules = "project_file" if "board.kicad_pro" in files else "defaults"
                design = KiCadAdapter().parse(files["board.kicad_pcb"], filename="b.kicad_pcb")
                made = {"report": REPORT}
                if self.path == "/fill":
                    made = {"copper": {"zones": [[] if z.keepout else [[la, False, path(z)] for la in z.layers]
                                                 for z in design.zones]}}  # fmt: skip
                elif self.path == "/open":
                    stats = design.stats.model_dump()
                    made = {"board": behaviour["open"](files, {k: stats[v] for k, v in COUNTED.items()})}
                payload = {"ok": True, **made, "rules": rules, "kicad_version": "9.0.6", "duration_seconds": 1.0}
            data = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    settings.eda_url = f"http://127.0.0.1:{httpd.server_address[1]}"
    yield received, behaviour
    httpd.shutdown()
    httpd.server_close()


@pytest.fixture
def job_queue(db: Session, settings: Settings) -> InlineQueue:
    return InlineQueue(db, settings.local_storage_path, settings)


@pytest.fixture
def app(settings: Settings, db: Session, test_redis, mailer: MemoryEmailSender, job_queue: InlineQueue):
    app = create_app(settings)
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_redis] = lambda: test_redis
    app.dependency_overrides[get_storage] = lambda: LocalStorage(settings.local_storage_path)
    app.dependency_overrides[get_email_sender] = lambda: mailer
    app.dependency_overrides[get_job_queue] = lambda: job_queue  # import jobs run inline
    return app


@pytest.fixture
def make_client(app) -> Iterator[Callable[..., TestClient]]:
    """Factory for independent clients (separate cookie jars = separate users)."""
    clients: list[TestClient] = []

    def factory(csrf: bool = True) -> TestClient:
        c = TestClient(app, headers={"X-VIA-Request": "1"} if csrf else {})
        c.__enter__()
        clients.append(c)
        return c

    yield factory
    for c in clients:
        c.__exit__(None, None, None)


@pytest.fixture
def client(make_client) -> TestClient:
    return make_client()


PASSWORD = "correct horse battery"


def register(client: TestClient, email: str, name: str = "Test User", password: str = PASSWORD) -> dict:
    resp = client.post("/api/v1/auth/register", json={"email": email, "password": password, "display_name": name})
    assert resp.status_code == 201, resp.json()
    return resp.json()


def new_id() -> uuid.UUID:
    return uuid.uuid4()
