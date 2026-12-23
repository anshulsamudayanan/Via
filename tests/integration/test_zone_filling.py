# ruff: noqa: E501  (test data)
"""Copper zones are filled by KiCad: when a save moved copper, and for an unsaved draft on request.

The service is a stand-in that "fills" each zone right up to its outline (``fake_eda``). Its bundles, the sandboxed
patching and the import are the real ones. ``scripts/kicad_fill.py`` has KiCad itself fill real boards.
"""

from __future__ import annotations

import uuid

import pytest

from tests.engineering.synthetic import Board
from tests.engineering.test_zone_fill import archive
from tests.integration.conftest import register
from tests.integration.test_drafts_api import Studio, edit, thing
from via_api import eda, ratelimit
from via_api.services import drafts as drafts_svc
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import ZoneFill

BOX = [(2.0, 2.0), (38.0, 2.0), (38.0, 28.0), (2.0, 28.0)]
OLD = [(3.0, 3.0), (37.0, 3.0), (37.0, 27.0), (3.0, 27.0)]
NEW_AREA = {"outline": [[30, 20], [36, 20], [36, 26]], "layers": ["F.Cu"], "net": "A"}
FILL = ("Fill zones", [{"kind": "fill_zones", "target": {"kind": "zones", "id": "zones"}, "after": {}}])
STALE = "Their copper doesn't match the new board yet: fill them in KiCad (press B) before you have it made."


def board() -> bytes:
    b = Board().footprint("R1", 5, 5, [{"net": "A"}]).footprint("R2", 15, 5, [{"net": "A"}])
    return b.zone("A", "B.Cu", BOX, OLD).bytes()


def upload(client, data: bytes, filename: str) -> tuple[Studio, dict]:
    project = client.post("/api/v1/projects", json={"name": "Zones"}).json()
    imported = client.post("/api/v1/pcb/import", data={"project_id": project["id"]},
                           files={"file": (filename, data, "application/octet-stream")}).json()  # fmt: skip
    norm = client.get(f"/api/v1/pcb/{imported['design']['id']}/normalized").json()
    parts = {c["reference"]: c for c in norm["components"]} | {"zone": norm["zones"][0]}
    return Studio(client, imported["design"]["id"], imported["revision"]["id"]), parts


@pytest.fixture
def project(client, fake_eda):
    """A board with its KiCad project, so with its clearances."""
    register(client, "zones@example.com")
    return *upload(client, archive(board()), "z.zip"), *fake_eda


@pytest.fixture
def bare(client, fake_eda):
    register(client, "zones@example.com")
    return *upload(client, board(), "z.kicad_pcb"), *fake_eda


def saved(client, studio: Studio) -> tuple[dict, list]:
    """The change set of a save, and the zones of the revision it made."""
    resp = studio.save()
    assert resp.status_code == 202, resp.text
    cs = client.get(f"/api/v1/change-sets/{resp.json()['id']}").json()
    assert cs["status"] == "applied", cs
    norm = client.get(f"/api/v1/pcb/{cs['design_id']}/normalized").json()
    return cs, norm["zones"]


def corners(zone: dict) -> list:
    """The copper of a zone, one list of corners in mm per piece."""
    return [ZoneFill(**f).corners() for f in zone["fills"]]


def test_a_save_that_moved_copper_fills_the_zones_again(client, project):
    studio, parts, received, _ = project
    new = str(uuid.uuid4())
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]), ("Draw a zone", [thing("add_zone", new, **NEW_AREA)]))
    cs, zones = saved(client, studio)
    assert cs["result"]["zones"] == {"filled": True, "kicad_version": "9.0.6", "rules": "project"}
    # KiCad got the board as it is after the edits, with its project.
    (bundle,) = received
    sent = KiCadAdapter().parse(bundle["board.kicad_pcb"], filename="b.kicad_pcb")
    assert (sent.components[0].position.x, len(sent.zones), "board.kicad_pro" in bundle) == (9, 2, True)
    # Its copper is in the new revision, for the new zone too.
    assert [(z["id"], z["filled"], corners(z)) for z in zones] == [
        (parts["zone"]["id"], True, [BOX]), (new, True, [[(30, 20), (36, 20), (36, 26)]]),
    ]  # fmt: skip


def test_kicad_is_left_alone_when_no_copper_moved(client, project):
    studio, parts, received, _ = project
    studio.send(0, ("Rename R1", [edit(parts["R1"], reference="R9", locked=True)]))
    cs, zones = saved(client, studio)
    assert (cs["result"]["zones"], received, corners(zones[0])) == (None, [], [OLD])


def test_without_the_project_the_zones_are_filled_only_when_asked(client, bare):
    """KiCad would take its own default clearances, and those may be less than what the board needs."""
    studio, parts, received, _ = bare
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]))
    cs, zones = saved(client, studio)
    message = f"The file has no KiCad project (.kicad_pro) with it, so VIA doesn't know your clearances and left the zones alone. {STALE}"
    assert cs["result"]["zones"] == {"filled": False, "message": message}
    assert (received, corners(zones[0])) == ([], [OLD])
    studio.revision_id, studio.version = cs["result_revision_id"], None
    studio.send(0, FILL)
    cs, zones = saved(client, studio)
    assert (cs["title"], cs["result"]["zones"]["rules"]) == ("Studio: zones filled", "defaults")
    assert [(c["kind"], c["before"], c["status"]) for c in cs["changes"]] == [("fill_zones", {"zones": 1}, "applied")]
    assert (len(received), corners(zones[0])) == (1, [BOX])


@pytest.mark.parametrize(("problem", "why"), [
    ("fail", "KiCad couldn't load or check this board."), ("busy", "KiCad is busy; retry later."),
    ("missing", "KiCad isn't connected to this server."), ("down", "The KiCad service couldn't be reached."),
])  # fmt: skip
def test_a_save_is_not_held_up_by_kicad(client, project, settings, monkeypatch, problem, why):
    studio, parts, _, behaviour = project
    behaviour["mode"] = problem
    monkeypatch.setattr(eda, "BUSY_WAIT_SECONDS", 0)
    if problem in {"missing", "down"}:
        settings.eda_url = None if problem == "missing" else "http://127.0.0.1:9"
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]), FILL)
    cs, zones = saved(client, studio)
    assert cs["result"]["zones"] == {"filled": False, "message": f"{why} {STALE}"}
    assert [(c["kind"], c["status"], c["status_reason"]) for c in cs["changes"]] == [
        ("edit_component", "applied", None), ("fill_zones", "refused", f"{why} {STALE}"),
    ]  # fmt: skip
    assert corners(zones[0]) == [OLD]


def test_copper_that_does_not_fit_the_board_is_not_taken(client, project, monkeypatch):
    studio, parts, _, _ = project
    answer = {"ok": True, "copper": {"zones": [[["F.Cu", False, [0, 0, 1, 1, 2, 2]]]]}, "kicad_version": "9.0.6"}
    monkeypatch.setattr(eda.EdaClient, "fill", lambda self, bundle: answer)
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]))
    cs, zones = saved(client, studio)
    assert cs["result"]["zones"]["message"].startswith("KiCad's copper for the zone on B.Cu doesn't fit this board")
    assert corners(zones[0]) == [OLD]


# ------------------------------------------------------------------------- an unsaved draft


def fill(studio: Studio, version: str | None = "own"):
    version = studio.version if version == "own" else version
    started = studio.client.post(f"{studio.url}/fill", json={"revision_id": studio.revision_id, "version": version})
    params = {"revision_id": studio.revision_id, **({"version": version} if version else {})}
    return started, studio.client.get(f"{studio.url}/fill", params=params)


def test_the_zones_of_a_draft_are_filled_for_the_screen(client, bare):
    studio, parts, received, _ = bare
    assert studio.get()["kicad"] is True
    started, answer = fill(studio)  # nothing edited yet
    assert (started.status_code, answer.json()["ids"]) == (202, [parts["zone"]["id"]])
    new, area = str(uuid.uuid4()), str(uuid.uuid4())
    rules = {"tracks": False, "vias": True, "pads": True, "copper_pour": False, "footprints": True}
    studio.send(
        0,
        ("Move R1", [edit(parts["R1"], x=9)]),
        ("Draw a zone", [thing("add_zone", new, **NEW_AREA)]),
        (
            "Draw a keep-out",
            [thing("add_zone", area, outline=[[5, 5], [9, 5], [9, 9]], layers=["B.Cu"], keepout=rules)],
        ),
        ("Move R1", [edit(parts["R1"], x=30)]),
        cursor=3,  # the last one was undone
    )
    started, answer = fill(studio)
    assert (started.status_code, answer.headers["cache-control"]) == (202, "private, no-store")
    made = answer.json()
    assert (made["status"], made["kicad_version"], made["rules"]) == ("done", "9.0.6", "defaults")
    assert made["ids"] == [parts["zone"]["id"], new, area]
    # In steps of 0.1 µm, as in the normalized design.
    assert made["copper"][1:] == [
        [{"layer": "F.Cu", "path": [300_000, 200_000, 60_000, 0, 0, 60_000], "stroke": 0.0}],
        [],
    ]
    sent = KiCadAdapter().parse(received[-1]["board.kicad_pcb"], filename="b.kicad_pcb")
    assert (sent.components[0].position.x, len(sent.zones)) == (9, 3)
    # Nothing was saved, and the draft is as it was.
    assert client.get(f"/api/v1/designs/{studio.url.split('/')[4]}").json()["revision_count"] == 1
    assert (studio.get()["cursor"], len(studio.get()["transactions"])) == (3, 4)


def test_filling_a_draft_says_what_went_wrong(client, bare, job_queue, settings, test_redis):
    studio, parts, received, behaviour = bare
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]))
    # Another tab went on: this one doesn't know the board any more.
    started, answer = fill(studio, version=str(uuid.uuid4()))
    assert (started.status_code, started.json()["error"]["code"]) == (409, "draft_conflict")
    assert answer.json() == {"status": "failed", "message": "Filling stopped unexpectedly. Please try again."}
    behaviour["mode"] = "fail"
    assert fill(studio)[1].json() == {"status": "failed", "message": "KiCad couldn't load or check this board."}
    # The next try is still running: the answer of the last one isn't given again, and it isn't started twice.
    me = client.get("/api/v1/auth/me").json()
    user = uuid.UUID(me.get("user", me)["id"])
    job = drafts_svc.fill_job_id(user, uuid.UUID(studio.revision_id), uuid.UUID(studio.version))
    job_queue.alive = {job}
    started, answer = fill(studio)
    assert (started.status_code, answer.json(), len(received)) == (202, {"status": "running"}, 1)
    job_queue.alive = set()
    job_queue.fail = True
    assert fill(studio)[0].json()["error"]["code"] == "queue_unavailable"
    job_queue.fail = False
    test_redis.set(f"via:rl:{ratelimit.FILLS_PER_USER.name}:{user}", ratelimit.FILLS_PER_USER.max_requests, ex=3600)
    assert fill(studio)[0].status_code == 429
    settings.eda_url = None
    assert (fill(studio)[0].status_code, studio.get()["kicad"]) == (503, False)


def test_nobody_else_gets_the_copper_of_a_draft(make_client, client, bare):
    studio, parts, _, _ = bare
    studio.send(0, ("Move R1", [edit(parts["R1"], x=9)]))
    assert fill(studio)[1].json()["status"] == "done"
    viewer = make_client()
    register(viewer, "viewer@example.com")
    project = client.get(f"/api/v1/designs/{studio.url.split('/')[4]}").json()["project_id"]
    added = client.post(f"/api/v1/projects/{project}/members", json={"email": "viewer@example.com", "role": "viewer"})
    assert added.status_code == 201
    theirs = Studio(viewer, studio.url.split("/")[4], studio.revision_id)
    started, answer = fill(theirs, version=studio.version)
    assert (started.status_code, answer.json()["status"]) == (403, "failed")
