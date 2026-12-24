"""Worker-side KiCad DRC: sandboxed bundle → internal service → kicad_drc findings.

The service is faked here with a local HTTP server returning KiCad 9.0.6's real report for the
reference board; the real service (KiCad in Docker) runs in CI's end-to-end job.
"""

from __future__ import annotations

import io
import json
import time
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from tests.integration.conftest import register
from via_api import eda

FIXTURES = Path(__file__).resolve().parents[1] / "engineering" / "fixtures"
REF = (FIXTURES / "via_reference_v8.kicad_pcb").read_bytes()


def zip_project() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("proj/ref.kicad_pcb", REF)
        zf.writestr("proj/ref.kicad_pro", json.dumps({"board": {"design_settings": {"rules": {"min_clearance": 0.2}}}}))
        zf.writestr("proj/notes.txt", "not sent to KiCad")
    return buf.getvalue()


def analyse(client, filename, data):
    register(client, "drc@example.com")
    project = client.post("/api/v1/projects", json={"name": "DRC"}).json()
    imported = client.post(
        "/api/v1/pcb/import",
        data={"project_id": project["id"]},
        files={"file": (filename, data, "application/octet-stream")},
    ).json()
    run = client.post(f"/api/v1/designs/{imported['design']['id']}/analysis-runs", json={}).json()
    return client.get(f"/api/v1/analysis-runs/{run['id']}").json()


def test_project_archive_is_bundled_and_checked_with_its_rules(client, fake_eda):
    received, _ = fake_eda
    run = analyse(client, "ref.zip", zip_project())
    assert run["status"] == "succeeded"
    (bundle,) = received
    assert set(bundle) == {"board.kicad_pcb", "board.kicad_pro"}  # fixed names; other files dropped
    assert bundle["board.kicad_pcb"] == REF
    drc = next(c for c in run["checks"] if c["check_id"] == "kicad_drc")
    assert drc["status"] == "ok" and drc["finding_count"] == 15
    assert drc["details"]["rules"] == "project rules (.kicad_pro)" and drc["details"]["kicad_version"] == "9.0.6"
    findings = client.get(
        f"/api/v1/analysis-runs/{run['id']}/findings", params={"source": "kicad_drc", "limit": 50}
    ).json()
    assert findings["total"] == 15
    assert {f["verification"] for f in findings["items"]} == {"verified"}
    assert findings["facets"]["source"]["kicad_drc"] == 15


def test_bare_board_uses_default_rules(client, fake_eda):
    received, _ = fake_eda
    run = analyse(client, "ref.kicad_pcb", REF)
    assert set(received[0]) == {"board.kicad_pcb"}
    findings = client.get(
        f"/api/v1/analysis-runs/{run['id']}/findings", params={"source": "kicad_drc", "limit": 50}
    ).json()
    assert {f["verification"] for f in findings["items"]} == {"heuristic"}


@pytest.mark.parametrize(
    ("mode", "message"),
    [("fail", "KiCad couldn't load or check this board."), ("busy", "KiCad is busy; retry later.")],
)
def test_service_errors_skip_the_check_with_the_reason(client, fake_eda, monkeypatch, mode, message):
    monkeypatch.setattr(eda, "BUSY_WAIT_SECONDS", 0)
    _, behaviour = fake_eda
    behaviour["mode"] = mode
    run = analyse(client, "ref.kicad_pcb", REF)
    assert run["status"] == "succeeded"  # other checks still ran
    drc = next(c for c in run["checks"] if c["check_id"] == "kicad_drc")
    assert drc["status"] == "skipped" and message in drc["message"]


def test_a_busy_kicad_is_asked_again(client, fake_eda, monkeypatch):
    received, behaviour = fake_eda
    # It opens the upload, and is busy when the check comes.
    behaviour["open"] = lambda files, counts: behaviour.update(mode="busy") or {"opens": True, "counts": counts}
    # Only this client's clock: others sleep as well, while they wait for the sandbox.
    clock = SimpleNamespace(monotonic=time.monotonic, sleep=lambda _: behaviour.update(mode="ok"))
    monkeypatch.setattr(eda, "time", clock)
    run = analyse(client, "ref.kicad_pcb", REF)
    assert len(received) == 2
    assert next(c for c in run["checks"] if c["check_id"] == "kicad_drc")["status"] == "ok"


def test_unreachable_service_skips_the_check(client, settings):
    settings.eda_url = "http://127.0.0.1:9"  # nothing listens there
    run = analyse(client, "ref.kicad_pcb", REF)
    drc = next(c for c in run["checks"] if c["check_id"] == "kicad_drc")
    assert drc["status"] == "skipped" and "couldn't be reached" in drc["message"]


def test_not_configured(client):
    run = analyse(client, "ref.kicad_pcb", REF)
    drc = next(c for c in run["checks"] if c["check_id"] == "kicad_drc")
    assert drc["status"] == "skipped" and "wasn't run" in drc["message"]
