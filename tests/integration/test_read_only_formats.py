"""Boards from tools whose files VIA reads but can't write: what looks works, and what changes says no.

The boards are VIA's own fixtures; what VIA reads in them is held to by ``tests/engineering/test_eagle.py`` and
``test_ipc2581.py``.
"""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest

from tests.integration.conftest import register
from tests.integration.test_versions_api import History, board

FIXTURES = Path(__file__).resolve().parents[1] / "engineering/fixtures"
EAGLE = (FIXTURES / "via_reference_v9.brd").read_bytes()
IPC_2581 = (FIXTURES / "via_reference_c.xml").read_bytes()


def upload(client, project_id: str, data: bytes = EAGLE, filename: str = "sensor.brd", **form):
    files = {"file": (filename, data, "application/octet-stream")}
    return client.post("/api/v1/pcb/import", data={"project_id": project_id, **form}, files=files)


@pytest.fixture
def project(client) -> dict:
    register(client, "eagle@example.com")
    return client.post("/api/v1/projects", json={"name": "From EAGLE"}).json()


@pytest.fixture
def imported(client, project) -> dict:
    made = upload(client, project["id"])
    assert made.status_code == 202, made.text
    return made.json()


def test_an_eagle_board_is_read_and_shown(client, imported):
    rev = client.get(f"/api/v1/revisions/{imported['revision']['id']}").json()
    assert (rev["status"], rev["source_format"], rev["format_name"]) == ("ready", "eagle", "EAGLE board")
    assert (rev["writable"], rev["outdated"], rev["y_axis"]) == (False, False, "up")
    assert {w["code"] for w in rev["warnings"]} >= {"board_holes", "not_shown"}

    url = f"/api/v1/pcb/{imported['design']['id']}"
    summary = client.get(url).json()
    assert (summary["source"]["format_version"], summary["source"]["y_axis"]) == ("9.6.2", "up")
    assert (summary["geometry"]["width"], summary["geometry"]["height"]) == (40, 30)
    assert summary["constraints"]["rules"]["min_clearance"] == 0.1524
    parts = client.get(f"{url}/components").json()["items"]
    assert [p["reference"] for p in parts if p["side"] == "bottom"] == ["J2", "R2", "U2"]
    assert {n["name"] for n in client.get(f"{url}/nets").json()["items"]} == {"VCC", "SIG", "GND"}
    layers = {la["name"]: la["user_name"] for la in client.get(f"{url}/layers").json()}
    assert layers["Edge.Cuts"] == "Dimension"
    assert client.get(f"{url}/normalized").json()["source"]["format"] == "eagle"
    assert client.get(f"/api/v1/files/{rev['source_file']['id']}/download").content == EAGLE


def test_an_ipc_2581_board_is_read_and_analysed(client, project):
    made = upload(client, project["id"], IPC_2581, "Board.XML").json()
    rev = client.get(f"/api/v1/revisions/{made['revision']['id']}").json()
    assert (rev["status"], rev["source_format"], rev["format_name"]) == ("ready", "ipc2581", "IPC-2581 board")
    assert (rev["writable"], rev["outdated"], rev["y_axis"]) == (False, False, "up")
    assert {w["code"] for w in rev["warnings"]} >= {"panel", "poured_copper"}
    url = f"/api/v1/pcb/{made['design']['id']}"
    summary = client.get(url).json()
    assert (summary["source"]["format_version"], summary["geometry"]["width"], summary["geometry"]["height"]) == (
        "C", 60, 40)  # fmt: skip
    layers = {la["name"]: la["user_name"] for la in client.get(f"{url}/layers").json()}
    assert layers["F.Cu"] == "TOP"

    design = f"/api/v1/designs/{made['design']['id']}"
    run = client.get(f"/api/v1/analysis-runs/{client.post(f'{design}/analysis-runs', json={}).json()['id']}").json()
    assert run["status"] == "succeeded" and not [c for c in run["checks"] if c["status"] == "failed"]
    answer = client.post(f"{design}/optimization-runs", json={"objectives": ["placement"]})
    assert (answer.status_code, answer.json()["error"]["code"]) == (409, "format_read_only")
    assert "IPC-2581 board" in answer.json()["error"]["message"]


def test_it_is_analysed_without_kicad(client, project, fake_eda):
    received, behaviour = fake_eda
    opened = []
    behaviour["open"] = lambda files, counts: opened.append(files) or {"opens": True, "counts": counts}
    imported = upload(client, project["id"]).json()
    run = client.post(f"/api/v1/designs/{imported['design']['id']}/analysis-runs", json={}).json()
    run = client.get(f"/api/v1/analysis-runs/{run['id']}").json()
    assert run["status"] == "succeeded"
    checks = {c["check_id"]: c for c in run["checks"]}
    assert not [c for c in checks.values() if c["status"] == "failed"]
    assert checks["kicad_drc"]["status"] == "skipped" and "needs a KiCad board" in checks["kicad_drc"]["message"]
    assert checks["netclass_track_width"]["status"] == checks["copper_islands"]["status"] == "ok"
    found = client.get(f"/api/v1/analysis-runs/{run['id']}/findings").json()["items"]
    assert found and client.get(f"/api/v1/findings/{found[0]['id']}").json()["y_axis"] == "up"
    # KiCad was neither asked nor is anything said in its name.
    assert not received and not opened
    assert client.get(f"/api/v1/revisions/{imported['revision']['id']}").json()["kicad"] is None


def test_it_cannot_be_changed(client, imported, db):
    design, revision = imported["design"]["id"], imported["revision"]["id"]
    norm = client.get(f"/api/v1/pcb/{design}/normalized").json()
    r1 = next(c for c in norm["components"] if c["reference"] == "R1")
    move = {"kind": "move_component", "target": {"kind": "component", "id": r1["id"]}, "after": {"x": 12, "y": -10}}
    url, on = f"/api/v1/designs/{design}", {"revision_id": revision, "version": None}
    edits = {"revision_id": revision, "version": None, "next_version": str(uuid.uuid4()), "keep": 0, "cursor": 0,
             "append": []}  # fmt: skip
    answers = [
        client.post(f"{url}/change-sets", json={"changes": [move]}),
        client.post(f"{url}/optimization-runs", json={"objectives": ["placement"]}),
        client.patch(f"{url}/draft", json=edits),
        *(client.post(f"{url}/draft/{what}", json=on) for what in ("save", "fill", "check")),
        client.post(f"{url}/draft/optimize", json={**on, "objectives": ["placement"]}),
    ]
    for answer in answers:
        assert (answer.status_code, answer.json()["error"]["code"]) == (409, "format_read_only"), answer.text
        assert "EAGLE board" in answer.json()["error"]["message"]
    draft = client.get(f"{url}/draft", params={"revision_id": revision}).json()
    assert (draft["version"], draft["transactions"]) == (None, [])
    assert client.get(f"{url}/change-sets").json() == []


def test_a_design_can_go_from_one_tool_to_the_other(client):
    register(client, "eagle@example.com")
    history = History(client, board())
    assert upload(client, history.project["id"], design_id=history.design_id).status_code == 202
    revisions = history.revisions()
    assert [revisions[n]["writable"] for n in (1, 2)] == [True, False] and history.current() == 2
    ids = {k: revisions[n]["id"] for k, n in (("base", 1), ("head", 2))}
    compared = client.get(f"/api/v1/designs/{history.design_id}/compare", params=ids)
    assert compared.status_code == 200, compared.text
    # Back on the KiCad revision, the board can be edited again.
    assert history.restore(1).status_code == 200
    assert history.change(7)["status"] == "applied"


@pytest.mark.parametrize(
    ("data", "says"),
    [
        (b"\x10\x00" + b"\0" * 30, "EAGLE 6 or later"),
        (b"<?xml version='1.0'?><eagle version='9'><drawing><schematic/></drawing></eagle>", "holds a schematic"),
        (b"<!DOCTYPE eagle [<!ENTITY a 'aaaa'>]><eagle>&a;</eagle>", "entity declarations"),
    ],
)
def test_what_is_no_board_is_refused_with_the_reason(client, project, data, says):
    rev = client.get(f"/api/v1/revisions/{upload(client, project['id'], data).json()['revision']['id']}").json()
    assert (rev["status"], rev["error_code"]) == ("failed", "invalid_file") and says in rev["error_message"]


def test_an_ipc_2581_file_without_a_board_is_refused_with_the_reason(client, project):
    bom = b"<IPC-2581 revision='C'><Content><FunctionMode mode='BOM'/></Content></IPC-2581>"
    rev = client.get(
        f"/api/v1/revisions/{upload(client, project['id'], bom, 'bom.xml').json()['revision']['id']}"
    ).json()
    assert (rev["status"], rev["error_code"]) == ("failed", "invalid_file")
    assert "holds only a parts list" in rev["error_message"]


def test_other_brd_files_are_refused_at_once(client, project):
    answer = upload(client, project["id"], b"Allegro \x00\x01 board")
    assert (answer.status_code, answer.json()["error"]["code"]) == (415, "unsupported_file_type")
    assert ".brd" in answer.json()["error"]["message"]
    answer = upload(client, project["id"], b"<?xml version='1.0'?><svg/>", "drawing.xml")
    assert (answer.status_code, answer.json()["error"]["code"]) == (415, "unsupported_file_type")
