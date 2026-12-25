"""Converting a board of another tool to KiCad: a new revision that can be edited, next to the original.

What the KiCad board looks like is held to by ``tests/engineering/test_convert.py``.
"""

from __future__ import annotations

import io
import zipfile

import pytest

from tests.integration.conftest import register
from tests.integration.test_read_only_formats import EAGLE, IPC_2581, upload
from tests.integration.test_versions_api import board
from via_api.jobs import reap_imports
from via_api.models import DesignRevision
from via_api.models.base import utcnow
from via_pcb import parse_pcb


@pytest.fixture
def project(client) -> dict:
    register(client, "eagle@example.com")
    return client.post("/api/v1/projects", json={"name": "From EAGLE"}).json()


@pytest.fixture
def imported(client, project) -> dict:
    return upload(client, project["id"]).json()


def convert(client, imported: dict):
    return client.post(f"/api/v1/revisions/{imported['revision']['id']}/convert")


def design_of(client, imported: dict) -> dict:
    return client.get(f"/api/v1/designs/{imported['design']['id']}").json()


def test_an_eagle_board_becomes_a_kicad_project(client, imported, fake_eda):
    received, _ = fake_eda
    answer = convert(client, imported)
    assert answer.status_code == 202, answer.text
    made = answer.json()
    assert (made["status"], made["revision_number"], made["source_format"], made["writable"]) == (
        "ready", 2, "kicad", True)  # fmt: skip
    assert made["parent_revision_id"] == imported["revision"]["id"]
    assert made["source_file"]["original_filename"] == "sensor.zip"
    assert made["conversion"]["from_format"] == "EAGLE board"
    notes = {n["code"]: n["message"] for n in made["conversion"]["notes"]}
    assert notes["zones_filled"] == "KiCad 9.0.6 filled the zones, with the rules of the original."
    assert {"part_names", "not_shown", "least_widths"} <= notes.keys()
    # KiCad had the rules for that, and opened the result.
    assert [sorted(files) for files in received] == [["board.kicad_dru", "board.kicad_pcb", "board.kicad_pro"]]
    assert (made["kicad"]["opens"], made["kicad"]["differences"]) == (True, [])

    design = design_of(client, imported)
    assert (design["current_revision"]["id"], design["revision_count"]) == (made["id"], 2)
    file = client.get(f"/api/v1/files/{made['source_file']['id']}/download").content
    stored = zipfile.ZipFile(io.BytesIO(file))
    pcb = parse_pcb(stored.read("sensor/sensor.kicad_pcb"), filename="b.kicad_pcb")
    assert all(z.filled for z in pcb.zones if not z.keepout)
    summary = client.get(f"/api/v1/pcb/{design['id']}").json()
    assert summary["constraints"]["rules_source"] == "project_file"
    assert summary["constraints"]["rules"]["min_clearance"] == 0.1524

    lineage = client.get(f"/api/v1/designs/{design['id']}/lineage").json()
    assert [(e["revision_number"], e["title"], e["change_set_id"]) for e in lineage] == [
        (1, None, None), (2, "Converted to KiCad", None)]  # fmt: skip
    # The original is as it was, and can be the current one again.
    assert client.get(f"/api/v1/revisions/{imported['revision']['id']}").json()["conversion"] is None
    assert client.post(f"/api/v1/revisions/{imported['revision']['id']}/restore").status_code == 200
    assert design_of(client, imported)["current_revision"]["source_format"] == "eagle"


def test_a_converted_board_can_be_changed_and_checked(client, imported, fake_eda):
    convert(client, imported)
    url = f"/api/v1/designs/{imported['design']['id']}"
    norm = client.get(f"/api/v1/pcb/{imported['design']['id']}/normalized").json()
    r1 = next(c for c in norm["components"] if c["reference"] == "R1")
    x, y = r1["position"]["x"] + 1, r1["position"]["y"]
    move = {"kind": "move_component", "target": {"kind": "component", "id": r1["id"]}, "after": {"x": x, "y": y}}
    made = client.post(f"{url}/change-sets", json={"changes": [move]})
    assert made.status_code == 201, made.text
    applied = client.post(f"/api/v1/change-sets/{made.json()['id']}/apply")
    assert applied.status_code == 202, applied.text
    done = client.get(f"/api/v1/change-sets/{made.json()['id']}").json()
    assert (done["status"], done["result"]["zones"]["rules"]) == ("applied", "project")
    now = client.get(f"/api/v1/pcb/{imported['design']['id']}/normalized").json()
    assert next(c for c in now["components"] if c["reference"] == "R1")["position"] == {"x": x, "y": y}
    # The name doesn't grow with it, and the new revision isn't a conversion.
    current = design_of(client, imported)["current_revision"]
    assert (current["revision_number"], current["conversion"]) == (3, None)
    assert client.post(f"{url}/optimization-runs", json={"objectives": ["placement"]}).status_code == 202
    run = client.post(f"{url}/analysis-runs", json={}).json()
    checks = client.get(f"/api/v1/analysis-runs/{run['id']}").json()["checks"]
    assert next(c for c in checks if c["check_id"] == "kicad_drc")["status"] == "ok"


def test_without_kicad_the_zones_wait(client, imported):
    made = convert(client, imported).json()
    assert (made["status"], made["kicad"]) == ("ready", None)
    first = made["conversion"]["notes"][0]
    assert first["code"] == "zones_not_filled" and "isn't connected" in first["message"]


def test_an_ipc_2581_board_becomes_a_board_without_rules(client, project, fake_eda):
    received, _ = fake_eda
    imported = upload(client, project["id"], IPC_2581, "Board.XML").json()
    made = convert(client, imported).json()
    assert (made["status"], made["source_file"]["original_filename"]) == ("ready", "Board.kicad_pcb"), made
    assert "no_rules" in {n["code"] for n in made["conversion"]["notes"]}
    assert not received  # KiCad would have filled the zones with clearances nobody asked for


def test_what_is_refused(client, make_client, project, imported, db):
    kicad = upload(client, project["id"], board(), "k.kicad_pcb").json()
    answer = convert(client, kicad)
    assert (answer.status_code, answer.json()["error"]["code"]) == (409, "nothing_to_convert")
    failed = upload(client, project["id"], b"<?xml version='1.0'?><eagle><drawing/></eagle>", "e.brd").json()
    assert convert(client, failed).json()["error"]["code"] == "not_parsed"

    made = convert(client, imported).json()
    again = convert(client, imported)
    assert (again.status_code, again.json()["error"]["code"]) == (409, "already_converted")
    assert again.json()["error"]["details"] == {"revision_id": made["id"], "revision_number": 2}
    assert "Revision 2 is the KiCad board of revision 1" in again.json()["error"]["message"]

    viewer = make_client()
    register(viewer, "viewer@example.com")
    client.post(f"/api/v1/projects/{project['id']}/members", json={"email": "viewer@example.com", "role": "viewer"})
    answer = convert(viewer, imported)
    assert (answer.status_code, answer.json()["error"]["code"]) == (403, "forbidden")
    client.post(f"/api/v1/projects/{project['id']}/archive")
    assert convert(client, imported).status_code == 409


def test_a_board_that_kicad_cannot_open_is_not_kept(client, imported, fake_eda):
    _, behaviour = fake_eda
    behaviour["open"] = lambda files, counts: {"opens": False}
    made = convert(client, imported).json()
    assert (made["status"], made["error_code"], made["source_file"]) == ("failed", "kicad_cannot_open", None)
    assert design_of(client, imported)["current_revision"]["id"] == imported["revision"]["id"]
    # It can be tried again, for example with a newer VIA.
    behaviour["open"] = lambda files, counts: {"opens": True, "counts": counts}
    again = convert(client, imported).json()
    assert (again["status"], again["revision_number"]) == ("ready", 3)


def test_a_conversion_that_cannot_start_or_got_lost(client, imported, job_queue, db, settings, monkeypatch):
    job_queue.fail = True
    answer = convert(client, imported)
    assert (answer.status_code, answer.json()["error"]["code"]) == (503, "queue_unavailable")
    job_queue.fail, job_queue.run = False, False
    waiting = convert(client, imported).json()
    assert (waiting["status"], waiting["revision_number"], waiting["source_sha256"]) == ("pending", 3, "")
    assert "is being made" in convert(client, imported).json()["error"]["message"]
    # The queue lost the job: the reaper queues it again, and the board is made then.
    job_queue.run = True
    from datetime import timedelta

    report = reap_imports(
        db, job_queue, settings, now=utcnow() + timedelta(seconds=settings.job_lost_after_seconds + 5)
    )
    assert [str(r) for r in report.requeued] == [waiting["id"]]
    made = client.get(f"/api/v1/revisions/{waiting['id']}").json()
    assert (made["status"], made["object_counts"]["component_count"]) == ("ready", 8)


def test_the_original_has_to_be_there(client, imported, db, settings):
    revision = db.get(DesignRevision, imported["revision"]["id"])
    revision.source_sha256 = "0" * 64
    db.commit()
    made = convert(client, imported).json()
    assert (made["status"], made["error_code"]) == ("failed", "integrity_error")


def test_a_project_shows_who_converted_what(client, project, imported):
    convert(client, imported)
    events = client.get("/api/v1/activity", params={"project_id": project["id"]}).json()["items"]
    done = next(e for e in events if e["action"] == "design.converted")
    assert done["details"] == {"design": "sensor", "revision": 2, "from": 1}


def test_the_file_is_the_one_that_was_uploaded(client, imported):
    convert(client, imported)
    rev = client.get(f"/api/v1/revisions/{imported['revision']['id']}").json()
    assert client.get(f"/api/v1/files/{rev['source_file']['id']}/download").content == EAGLE
