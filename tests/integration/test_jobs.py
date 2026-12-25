"""RQ job entry points and the failure callback (without a live worker)."""

from __future__ import annotations

import gzip
import json
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from rq import SimpleWorker

from tests.integration.conftest import register
from tests.integration.test_read_only_formats import EAGLE
from via_api import jobs
from via_api.storage import LocalStorage

REF = (Path(__file__).resolve().parents[1] / "engineering" / "fixtures" / "via_reference_v8.kicad_pcb").read_bytes()


@pytest.fixture
def pending_revision(client, job_queue):
    job_queue.run = False  # leave the revision pending, as if waiting for a worker
    register(client, "jobs@example.com")
    project = client.post("/api/v1/projects", json={"name": "Jobs"}).json()
    resp = client.post(
        "/api/v1/pcb/import",
        data={"project_id": project["id"]},
        files={"file": ("board.kicad_pcb", REF, "application/octet-stream")},
    )
    return resp.json()["revision"]["id"]


@pytest.fixture
def job_env(monkeypatch, db, settings):
    """Point the job entry points at the test session and storage."""
    monkeypatch.setattr(jobs, "_session", lambda _settings: (db, SimpleNamespace(dispose=lambda: None)))
    monkeypatch.setattr(jobs, "get_storage", lambda: LocalStorage(settings.local_storage_path))
    monkeypatch.setattr(jobs, "get_settings", lambda: settings)
    monkeypatch.setattr(db, "close", lambda: None)  # the test fixture owns the session


def test_import_revision_job_parses_the_upload(client, pending_revision, job_env):
    assert jobs.import_revision(pending_revision) == "ready"
    assert client.get(f"/api/v1/revisions/{pending_revision}").json()["object_counts"]["net_count"] == 3


def test_import_job_for_a_deleted_revision_is_a_no_op(job_env):
    assert jobs.import_revision(str(uuid.uuid4())) == "missing"


def test_failure_callback_never_leaves_revisions_processing(client, pending_revision, job_env):
    job = SimpleNamespace(args=[pending_revision])
    jobs.on_import_failure(job, None, TimeoutError, TimeoutError("job timeout"), None)
    rev = client.get(f"/api/v1/revisions/{pending_revision}").json()
    assert rev["status"] == "failed"
    assert rev["error_code"] == "processing_failed"
    assert "Try uploading" in rev["error_message"]


def test_failure_callback_leaves_finished_revisions_alone(client, pending_revision, job_env):
    jobs.import_revision(pending_revision)
    jobs.on_import_failure(SimpleNamespace(args=[pending_revision]), None, RuntimeError, RuntimeError(), None)
    assert client.get(f"/api/v1/revisions/{pending_revision}").json()["status"] == "ready"


def test_rq_queue_enqueues_with_timeout_and_callback(settings, test_redis):
    queue = jobs.RQJobQueue(test_redis, settings)
    rid = uuid.uuid4()
    queue.enqueue_import(rid)
    job = queue.queue.fetch_job(f"import-{rid}-a1")
    assert job.func_name == "via_api.jobs.import_revision"
    assert list(job.args) == [str(rid), 1]
    # It can be a conversion: 8 times the parser's 60 s, 3 times KiCad (180 s, and 60 s of waiting), and the rest.
    assert job.timeout == 8 * 60 + 3 * (180 + 60) + 120
    assert job.failure_callback is jobs.on_import_failure  # resolved from the stored dotted path


def test_an_upload_is_opened_in_kicad_once(client, pending_revision, job_env, fake_eda):
    _, behaviour = fake_eda
    opened = []
    behaviour["open"] = lambda files, counts: opened.append(files) or {"opens": True, "counts": counts}
    for _ in range(2):  # the second time as after an update of VIA, which reads the same file again
        assert jobs.import_revision(pending_revision) == "ready"
    kicad = client.get(f"/api/v1/revisions/{pending_revision}").json()["kicad"]
    assert (kicad, len(opened)) == ({"version": "9.0.6", "opens": True, "differences": []}, 1)


def test_a_conversion_is_made_by_the_import_job(client, pending_revision, job_queue, job_env, fake_eda):
    """The revision has no file until the job makes it, and a second run finds it there."""
    project = client.get(f"/api/v1/revisions/{pending_revision}").json()["project_id"]
    files = {"file": ("sensor.brd", EAGLE, "application/octet-stream")}
    eagle = client.post("/api/v1/pcb/import", data={"project_id": project}, files=files).json()["revision"]["id"]
    assert jobs.import_revision(eagle) == "ready"
    made = client.post(f"/api/v1/revisions/{eagle}/convert").json()
    assert (made["status"], made["source_file"]) == ("pending", None)
    # A crash says what to do about this one, and it can be asked for again.
    jobs.on_import_failure(SimpleNamespace(args=[made["id"]]), None, TimeoutError, TimeoutError("job timeout"), None)
    assert "Try converting" in client.get(f"/api/v1/revisions/{made['id']}").json()["error_message"]
    made = client.post(f"/api/v1/revisions/{eagle}/convert").json()
    for _ in range(2):
        assert jobs.import_revision(made["id"]) == "ready"
    now = client.get(f"/api/v1/revisions/{made['id']}").json()
    assert (now["source_file"]["original_filename"], now["kicad"]["opens"]) == ("sensor.zip", True)


def test_a_fill_waits_in_redis_for_the_browser_that_asked(pending_revision, job_env, fake_eda, settings, test_redis):
    jobs.import_revision(pending_revision)
    queue = jobs.RQJobQueue(test_redis, settings)
    assert (queue.job_alive("fill-me"), queue.job_result("fill-me")) == (False, None)
    queue.enqueue_draft("fill-me", "fill", uuid.UUID(pending_revision), [], {})
    assert (queue.job_alive("fill-me"), queue.job_result("fill-me")) == (True, None)
    SimpleWorker([queue.queue], connection=test_redis).work(burst=True)
    assert not queue.job_alive("fill-me")
    made = json.loads(gzip.decompress(queue.job_result("fill-me")))
    assert (made["status"], len(made["ids"]), len(made["copper"])) == ("done", 1, 1) and made["copper"][0]
    assert 0 < test_redis.ttl("rq:job:fill-me") <= 600 and 0 < test_redis.ttl("rq:results:fill-me") <= 600
