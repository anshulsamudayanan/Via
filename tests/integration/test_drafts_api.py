# ruff: noqa: E501  (test data)
"""Studio drafts: recording edits, undo, privacy, and saving them as the next verified revision.

Saving runs the real sandboxed exporter and importer inline, so these tests go from the edits a browser
sends to the KiCad file that comes out.
"""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy import func, select

from tests.engineering.synthetic import Board
from tests.integration.conftest import register
from via_api.models import ChangeSet, DesignDraft, DraftTransaction
from via_api.services import drafts as drafts_svc
from via_pcb.adapters.kicad import KiCadAdapter


def board() -> bytes:
    b = Board().footprint("R1", 5, 5, [{"net": "A"}], props={"Value": "10k"})
    b.footprint("R2", 15, 5, [{"net": "A"}]).footprint("R3", 25, 5, [{}])
    b.track((5, 5), (15, 5), 0.25, "A")
    return b.bytes()


class Studio:
    """What the browser does: keeps the draft's version and sends every change to it."""

    def __init__(self, client, design_id: str, revision_id: str) -> None:
        self.client, self.url = client, f"/api/v1/designs/{design_id}/draft"
        self.revision_id, self.version = revision_id, None

    def get(self, revision_id: str | None = None):
        return self.client.get(self.url, params={"revision_id": revision_id or self.revision_id}).json()

    def send(self, keep: int, *steps: tuple[str, list[dict]], cursor: int | None = None, **extra):
        body = {"revision_id": self.revision_id, "version": self.version, "next_version": str(uuid.uuid4()), "keep": keep,
                "append": [{"label": label, "changes": changes} for label, changes in steps],
                "cursor": keep + len(steps) if cursor is None else cursor, **extra}  # fmt: skip
        resp = self.client.patch(self.url, json=body)
        if resp.status_code == 200:
            self.version = resp.json()["version"]
        return resp

    def save(self):
        return self.client.post(f"{self.url}/save", json={"revision_id": self.revision_id, "version": self.version})


@pytest.fixture
def setup(client):
    register(client, "studio@example.com")
    project = client.post("/api/v1/projects", json={"name": "Studio"}).json()
    imported = client.post("/api/v1/pcb/import", data={"project_id": project["id"]},
                           files={"file": ("s.kicad_pcb", board(), "application/octet-stream")}).json()  # fmt: skip
    studio = Studio(client, imported["design"]["id"], imported["revision"]["id"])
    norm = client.get(f"/api/v1/pcb/{imported['design']['id']}/normalized").json()
    return project, imported["design"], studio, {c["reference"]: c for c in norm["components"]}


def edit(part: dict, **after) -> dict:
    return {"kind": "edit_component", "target": {"kind": "component", "id": part["id"], "label": part["reference"]},
            "after": after}  # fmt: skip


def parts_of(data: bytes) -> dict:
    return {c.reference: c for c in KiCadAdapter().parse(data, filename="x.kicad_pcb").components}


def test_edits_undo_and_redo_are_kept_on_the_server(setup):
    _, _, studio, parts = setup
    assert studio.get() == {
        "version": None,
        "cursor": 0,
        "transactions": [],
        "save": None,
        "others": [],
        "kicad": False,
    }
    assert studio.send(0, ("Move R1", [edit(parts["R1"], x=6, y=7)])).status_code == 200
    assert studio.send(1, ("Rotate R1", [edit(parts["R1"], rotation=-90)]), ("Lock R2", [edit(parts["R2"], locked=True)])).status_code == 200  # fmt: skip
    draft = studio.get()
    assert draft["version"] == studio.version and draft["cursor"] == 3
    assert [t["label"] for t in draft["transactions"]] == ["Move R1", "Rotate R1", "Lock R2"]
    target = {"kind": "component", "id": parts["R1"]["id"], "uuid": None, "label": "R1"}
    assert draft["transactions"][0]["changes"] == [
        {"kind": "edit_component", "target": target, "after": {"x": 6, "y": 7}}
    ]
    assert draft["transactions"][1]["changes"][0]["after"] == {"rotation": 270}  # angles are stored as 0 to 360
    # Undo twice, then go on from there: what was undone is gone, as in any editor.
    assert studio.send(3, cursor=1).status_code == 200
    assert (studio.get()["cursor"], len(studio.get()["transactions"])) == (1, 3)
    assert studio.send(1, ("Move R3", [edit(parts["R3"], x=30)])).status_code == 200
    assert [t["label"] for t in studio.get()["transactions"]] == ["Move R1", "Move R3"]


def test_two_tabs_cannot_overwrite_each_other_and_a_repeated_request_is_harmless(setup, db):
    _, _, studio, parts = setup
    again = str(uuid.uuid4())
    step = ("Move R1", [edit(parts["R1"], x=6)])
    assert studio.send(0, step, next_version=again).json() == {"version": again}
    # The answer was lost, so the browser sends the same request once more: nothing is added twice.
    studio.version = None
    assert studio.send(0, step, next_version=again).status_code == 200
    assert db.scalar(select(func.count()).select_from(DraftTransaction)) == 1
    # Another tab that started from the empty board, or from an older state, is told to reload.
    for stale in (None, str(uuid.uuid4())):
        other = Studio(studio.client, studio.url.split("/")[4], studio.revision_id)
        other.version = stale
        for resp in (other.send(0, ("Move R2", [edit(parts["R2"], x=1)])), other.save()):
            assert (resp.status_code, resp.json()["error"]["code"]) == (409, "draft_conflict")
    assert [t["label"] for t in studio.get()["transactions"]] == ["Move R1"]


def test_edits_that_could_not_be_written_are_refused_at_once(setup, monkeypatch):
    _, _, studio, parts = setup
    r1 = parts["R1"]
    bad = [
        edit(r1, x="6"),
        edit(r1, x=1e9),
        edit(r1, colour="red"),
        edit(r1, reference="  "),
        {**edit(r1, x=1), "before": {"x": 0}},  # what was there before is read from the board, never sent
        {"kind": "set_copper_layer_count", "target": {"kind": "stackup", "id": "stackup"}, "after": {"count": 3}},
        {"kind": "add_zone", "target": {"kind": "zone", "id": str(uuid.uuid4())}, "after": {"layers": ["F.Cu"]}},
        {"kind": "add_component", "target": {"kind": "component", "id": "not-a-uuid"}, "after": {}},
        edit(r1, value="10k\u2028ohm"),
        edit({**r1, "reference": "R\x001"}, x=1),  # NUL can't be stored
    ]
    for step in [("x", [change]) for change in bad] + [("R\x001", [edit(r1, x=1)])]:
        resp = studio.send(0, step)
        assert (resp.status_code, resp.json()["error"]["code"]) == (422, "validation_error"), step
    good = ("Move R1", [edit(r1, x=6)])
    for resp in (studio.send(1, good), studio.send(0, good, cursor=2)):  # no such transaction
        assert (resp.status_code, resp.json()["error"]["code"]) == (422, "invalid_draft")
    monkeypatch.setattr(drafts_svc, "MAX_DRAFT_CHANGES", 1)
    assert studio.send(0, good).status_code == 200
    assert studio.send(1, good).json()["error"]["code"] == "draft_full"
    assert studio.send(0, good).status_code == 200  # replacing it is fine
    assert len(studio.get()["transactions"]) == 1


def test_saving_makes_the_next_revision_and_clears_the_draft(client, setup, db):
    _, design, studio, parts = setup
    new = str(uuid.uuid4())
    copy = {"kind": "add_component", "target": {"kind": "component", "id": new, "label": "R4"},
            "after": {"copy_of": parts["R1"]["id"], "x": 8, "y": 12, "rotation": 0, "side": "bottom", "reference": "R4",
                      "pad_nets": {"0": None}}}  # fmt: skip
    remove = {"kind": "remove_component", "target": {"kind": "component", "id": parts["R3"]["id"], "label": "R3"}, "after": {}}  # fmt: skip
    studio.send(
        0,
        ("Move R1", [edit(parts["R1"], x=6, y=7)]),
        ("Move R1", [edit(parts["R1"], x=9, y=8)]),
        ("Edit R1", [edit(parts["R1"], rotation=90, value="4k7", properties={"MPN": "RC0603"})]),
        ("Place R4", [copy]),
        ("Move R4", [edit({"id": new, "reference": "R4"}, x=10)]),
        ("Delete R3", [remove]),
        ("Move R2", [edit(parts["R2"], x=40)]),
        cursor=6,  # the last move was undone
    )
    resp = studio.save()
    assert resp.status_code == 202, resp.text
    cs = client.get(f"/api/v1/change-sets/{resp.json()['id']}", params={"include_changes": False}).json()
    assert (cs["status"], cs["change_count"], cs["changes"]) == ("applied", 3, []), cs
    assert cs["title"] == "Studio: 1 part edited, 1 part added, 1 part removed"
    # One change per part, with what the board held before.
    changes = client.get(f"/api/v1/change-sets/{cs['id']}").json()["changes"]
    assert [(c["kind"], c["status"]) for c in changes] == [
        ("edit_component", "applied"), ("add_component", "applied"), ("remove_component", "applied")]  # fmt: skip
    assert changes[0]["before"] == {"x": 5, "y": 5, "rotation": 0, "value": "10k", "properties": {"MPN": None}}
    # The file holds the edits, and nothing else changed.
    made = parts_of(client.get(f"/api/v1/change-sets/{cs['id']}/download").content)
    assert set(made) == {"R1", "R2", "R4"}
    r1, r4 = made["R1"], made["R4"]
    assert (r1.position.x, r1.position.y, r1.rotation, r1.value, r1.properties["MPN"]) == (9, 8, 90, "4k7", "RC0603")
    assert (r4.position.x, r4.side.value, r4.uuid, r4.pads[0].net) == (10, "bottom", new, None)
    assert made["R2"].position.x == 15
    # The new revision is current and has no draft; the one it was made from has none left either.
    detail = client.get(f"/api/v1/designs/{design['id']}").json()
    assert detail["current_revision"]["id"] == cs["result_revision_id"] and detail["revision_count"] == 2
    empty = {"version": None, "cursor": 0, "transactions": [], "save": None, "others": [], "kicad": False}
    assert studio.get() == studio.get(cs["result_revision_id"]) == empty
    assert db.scalar(select(func.count()).select_from(DesignDraft)) == 0
    # A tab that still shows the old revision is told that there is a newer one, whatever it tries, and at its
    # first edit when it had none yet: they could never be saved.
    late = ("Move R2", [edit(parts["R2"], x=1)])
    for resp in (studio.send(7, late), studio.save(), Studio(client, design["id"], studio.revision_id).send(0, late)):
        assert (resp.status_code, resp.json()["error"]["code"]) == (409, "base_not_current")


def thing(kind: str, ident: str, **after) -> dict:
    target = "stackup" if ident == "stackup" else kind.split("_")[1]
    return {"kind": kind, "target": {"kind": target, "id": ident}, "after": after}


def test_routing_is_saved_into_the_board_file(client, setup):
    _, design, studio, _ = setup
    (old,) = client.get(f"/api/v1/pcb/{design['id']}/normalized").json()["tracks"]
    down, across, via = (str(uuid.uuid4()) for _ in range(3))
    corner, moved = {"x": 5, "y": 12}, {"x": 5, "y": 13}
    for kind, bad in (
        ("add_track", {"start": corner, "end": moved, "width": 0.3}), ("edit_track", {"width": 0}),
        ("add_via", {**corner, "diameter": 0.6}), ("edit_via", {"net": None}), ("remove_via", {"x": 1}),
    ):  # fmt: skip
        assert studio.send(0, ("x", [thing(kind, via, **bad)])).status_code == 422, kind
    studio.send(
        0,
        ("Route A", [
            thing("add_track", down, start={"x": 5, "y": 5}, end=corner, width=0.3, layer="F.Cu", net="A"),
            thing("add_via", via, **corner, diameter=0.6, drill=0.3, net="A"),
            thing("add_track", across, start=corner, end={"x": 15, "y": 12}, width=0.3, layer="B.Cu", net="A"),
        ]),
        ("Delete a track", [thing("remove_track", old["id"])]),
        ("Widen", [thing("edit_track", across, width=0.5)]),
        ("Move a via", [thing("edit_via", via, **moved), thing("edit_track", down, end=moved),
                        thing("edit_track", across, start=moved)]),
    )  # fmt: skip
    resp = studio.save()
    assert resp.status_code == 202, resp.text
    cs = client.get(f"/api/v1/change-sets/{resp.json()['id']}").json()
    assert (cs["status"], cs["title"]) == ("applied", "Studio: 2 tracks added, 1 via added, 1 track removed")
    assert cs["changes"][3]["before"] == {
        "start": {"x": 5, "y": 5}, "end": {"x": 15, "y": 5}, "width": 0.25, "layer": "F.Cu", "net": "A", "locked": False,
    }  # fmt: skip
    made = KiCadAdapter().parse(client.get(f"/api/v1/change-sets/{cs['id']}/download").content, filename="x.kicad_pcb")
    assert [(t.id, t.start.y, t.end.x, t.end.y, t.width, t.layer, t.net) for t in made.tracks] == [
        (down, 5, 5, 13, 0.3, "F.Cu", "A"), (across, 13, 15, 12, 0.5, "B.Cu", "A"),
    ]  # fmt: skip
    assert [(v.id, v.position.y, v.diameter, v.drill, v.net) for v in made.vias] == [(via, 13, 0.6, 0.3, "A")]
    # What the board can't hold is refused with a reason when saving, and the edits are kept.
    studio.revision_id, studio.version = cs["result_revision_id"], None
    for change, reason in (
        (thing("edit_track", across, layer="In1.Cu"), "The board has no copper layer called In1.Cu."),
        (thing("edit_via", via, drill=0.6), "A via's drill has to be smaller than the via."),
        (thing("edit_track", across, start={"x": 15, "y": 12}), "A track can't start and end at the same point."),
        (thing("remove_track", old["id"]), f"Track {old['id']} isn't in this revision."),
    ):
        assert studio.send(0, ("x", [change])).status_code == 200
        error = studio.save().json()["error"]
        assert (error["code"], error["message"]) == ("invalid_change", reason)
    # However often it is saved, the file is named after the board and its own revision.
    studio.send(0, ("Narrow", [thing("edit_track", across, width=0.4)]))
    file = client.get(f"/api/v1/change-sets/{studio.save().json()['id']}/download")
    assert 's-via-r3.kicad_pcb"' in file.headers["content-disposition"]


def test_zones_drawings_texts_and_layers_are_saved_into_the_board_file(client, setup):
    _, design, studio, _ = setup
    zone, area, line, text = (str(uuid.uuid4()) for _ in range(4))
    edge = client.get(f"/api/v1/pcb/{design['id']}/normalized").json()["outline"]["graphics"][0]
    box = [[2, 2], [38, 2], [38, 28], [2, 28]]
    rules = {"tracks": False, "vias": False, "pads": True, "copper_pour": False, "footprints": True}
    studio.send(
        0,
        ("Add 2 layers", [thing("set_copper_layer_count", "stackup", count=4)]),
        ("Draw a zone", [thing("add_zone", zone, outline=box, layers=["In1.Cu"], net="A", clearance=0.2)]),
        ("Name In1.Cu", [thing("edit_layer", "In1.Cu", user_name="Ground", type="power")]),
        ("Draw a keep-out", [thing("add_zone", area, outline=box[:3], layers=["F.Cu", "B.Cu"], keepout=rules)]),
        ("Resize the board", [thing("edit_graphic", edge["id"], points=[[0, 0], [42, 30]])]),
        ("Draw a line", [thing("add_graphic", line, shape="line", points=[[1, 1], [5, 1]], width=0.15, layer="F.SilkS")]),
        ("Write", [thing("add_text", text, text="Rev A", x=3, y=3, layer="F.SilkS", width=1, height=1, thickness=0.15)]),
        ("Write", [thing("edit_text", text, text="Rev B")]),
    )  # fmt: skip
    resp = studio.save()
    assert resp.status_code == 202, resp.text
    cs = client.get(f"/api/v1/change-sets/{resp.json()['id']}").json()
    assert (cs["status"], cs["title"]) == (
        "applied",
        "Studio: 2 zones added, 1 layer edited, 1 drawing edited, 1 drawing added, 1 text added, "
        "4 copper layers instead of 2",
    )
    made = KiCadAdapter().parse(client.get(f"/api/v1/change-sets/{cs['id']}/download").content, filename="x.kicad_pcb")
    assert [(z.id, z.layers, z.net, z.keepout) for z in made.zones] == [
        (zone, ["In1.Cu"], "A", False), (area, ["F.Cu", "B.Cu"], None, True),
    ]  # fmt: skip
    copper = [(la.name, la.user_name, la.source_type) for la in made.layers if la.kind == "copper"]
    assert copper[1:3] == [("In1.Cu", "Ground", "power"), ("In2.Cu", None, "signal")]
    assert (made.stats.board_width, made.graphics[-1].id, made.texts[-1].text) == (42.0, line, "Rev B")
    # A layer with something on it stays, and the edits do too.
    studio.revision_id, studio.version = cs["result_revision_id"], None
    studio.send(0, ("Remove 2 layers", [thing("set_copper_layer_count", "stackup", count=2)]))
    error = studio.save().json()["error"]
    assert error["message"] == "In1.Cu and In2.Cu can't go while something is on it: 1 zone."
    assert len(studio.get()["transactions"]) == 1


def test_what_cannot_be_saved_says_why_and_keeps_the_draft(client, setup, db):
    _, _, studio, parts = setup
    r1, r2 = parts["R1"], parts["R2"]
    assert studio.save().json()["error"]["code"] == "empty_change_set"  # nothing was ever recorded
    studio.send(0, ("Move R1", [edit(r1, x=6)]), ("Move R1 back", [edit(r1, x=5)]))
    assert studio.save().json()["error"]["code"] == "empty_change_set"
    for step, reason in [
        (("Rename R1", [edit(r1, reference="R2")]), "R2 is already used by another component."),
        (("Net of R1", [edit(r1, pad_nets={"0": "NOPE"})]), "The board has no net called NOPE."),
        (("Edit R9", [edit({"id": "gone", "reference": "R9"}, x=1)]), "Component R9 isn't in this revision."),
    ]:
        studio.send(0, step)
        error = studio.save().json()["error"]
        assert (error["code"], error["message"]) == ("invalid_change", reason)
        assert [t["label"] for t in studio.get()["transactions"]] == [step[0]]
    assert db.scalar(select(func.count()).select_from(ChangeSet)) == 0
    # Two parts may swap their references in one go.
    studio.send(0, ("Swap", [edit(r1, reference="R2"), edit(r2, reference="R1")]))
    assert studio.save().status_code == 202


def test_a_failed_save_keeps_the_edits_and_can_be_repeated(client, setup, job_queue, db):
    _, _, studio, parts = setup
    studio.send(0, ("Move R1", [edit(parts["R1"], x=6)]))
    job_queue.fail = True
    assert studio.save().status_code == 503
    job_queue.fail = False
    save = studio.get()["save"]
    assert (save["status"], save["error_code"], save["refused"]) == ("failed", "queue_unavailable", [])
    # Still editable, and the next attempt takes the place of the failed one.
    assert studio.send(1, ("Move R2", [edit(parts["R2"], x=16)])).status_code == 200
    job_queue.run = False
    cs = studio.save().json()
    assert cs["status"] == "applying" and db.scalar(select(func.count()).select_from(ChangeSet)) == 1
    # While it runs, the draft can be read but not changed.
    assert studio.get()["save"]["status"] == "applying"
    params = {"revision_id": studio.revision_id}
    for resp in (studio.send(2, ("x", [edit(parts["R1"], x=1)])), studio.save(), studio.client.delete(studio.url, params=params)):  # fmt: skip
        assert (resp.status_code, resp.json()["error"]["code"]) == (409, "save_in_progress")
    job_queue.run = True
    job_queue.enqueue_export(job_queue.exports[-1][0])
    assert client.get(f"/api/v1/change-sets/{cs['id']}").json()["status"] == "applied"
    assert studio.get()["version"] is None


def test_taking_a_change_out_of_a_failed_save_does_not_lose_it(client, setup, job_queue):
    _, _, studio, parts = setup
    studio.send(0, ("Move both", [edit(parts["R1"], x=6), edit(parts["R2"], x=16)]))
    job_queue.fail = True
    studio.save()
    job_queue.fail = False
    cs = client.get(f"/api/v1/change-sets/{studio.get()['save']['change_set_id']}").json()
    client.delete(f"/api/v1/change-sets/{cs['id']}/changes/{cs['changes'][0]['id']}")
    assert client.post(f"/api/v1/change-sets/{cs['id']}/apply").status_code == 202
    assert len(studio.get()["transactions"]) == 1  # the move of R1 is still in the draft


def test_edits_to_an_older_revision_are_kept_but_not_saved_over_a_newer_one(client, setup):
    _, design, studio, parts = setup
    studio.send(0, ("Move R1", [edit(parts["R1"], x=6)]))
    cs = client.post(f"/api/v1/designs/{design['id']}/change-sets", json={"changes": [
        {"kind": "move_component", "target": {"kind": "component", "id": parts["R2"]["id"]}, "after": {"x": 16, "y": 5}}]}).json()  # fmt: skip
    client.post(f"/api/v1/change-sets/{cs['id']}/apply")
    assert studio.save().json()["error"]["code"] == "base_not_current"
    current = client.get(f"/api/v1/designs/{design['id']}").json()["current_revision"]["id"]
    (other,) = studio.get(current)["others"]
    assert (other["revision_id"], other["revision_number"], other["edits"]) == (studio.revision_id, 1, 1)
    assert studio.send(1, ("Move R1", [edit(parts["R1"], x=7)])).status_code == 200  # what was begun in time goes on
    # After a rollback the draft's revision is current again, and the edits can be saved.
    client.post(f"/api/v1/change-sets/{cs['id']}/rollback")
    assert studio.save().status_code == 202


def test_unsaved_edits_can_go_on_on_a_newer_revision(client, make_client, setup):
    project, design, studio, parts = setup
    r1, r2, r3 = parts["R1"], parts["R2"], parts["R3"]

    def new(ident: str, ref: str, **after) -> dict:
        placed = {"copy_of": r1["id"], "x": 5, "y": 20, "rotation": 0, "side": "top", "reference": ref, **after}
        return {"kind": "add_component", "target": {"kind": "component", "id": ident, "label": ref}, "after": placed}

    mine = [
        edit(r1, x=6),
        edit(r2, locked=True, y=9),
        {**edit(r3), "kind": "remove_component"},
        new(str(uuid.uuid4()), "R4"),
    ]
    # Meanwhile somebody saves the board with R2 turned and moved, and with another new part called R4.
    theirs = [edit(r2, y=7, rotation=90), new(str(uuid.uuid4()), "R4", y=25)]
    cs = client.post(f"/api/v1/designs/{design['id']}/change-sets", json={"changes": theirs}).json()
    client.post(f"/api/v1/change-sets/{cs['id']}/apply")
    current = client.get(f"/api/v1/designs/{design['id']}").json()["current_revision"]["id"]
    here = Studio(client, design["id"], current)
    here.send(0, ("Move R3", [edit(r3, x=30)]))  # there are unsaved edits to that one as well

    def bring(**other):
        body = {
            "revision_id": current,
            "version": here.version,
            "made_on": studio.revision_id,
            "changes": mine,
            **other,
        }
        return client.post(f"{here.url}/bring-over", json=body)

    got = bring().json()
    assert [(c["kind"], c["target"]["label"], c["after"]) for c in got["changes"]] == [
        ("edit_component", "R1", {"x": 6}),
        ("edit_component", "R2", {"locked": True, "y": 9}),
        ("remove_component", "R3", {}),
        ("add_component", "R5", {**mine[3]["after"], "reference": "R5"}),
    ]
    assert got["refused"] == []
    assert [(n["target"]["label"], n["reason"]) for n in got["notes"]] == [
        ("R5", "It was called R4, which another part is by now."),
        ("R2", "Position changed in this revision too, and your edit replaces that."),
        ("R3", "Position changed in this revision too, and your edit removes it."),
    ]
    assert len(here.get()["transactions"]) == 1  # nothing was stored
    # They are edits like any other then, and are saved with those that were there.
    assert here.send(1, ("Edits to r1", got["changes"])).status_code == 200
    assert here.save().status_code == 202
    saved = client.get(f"/api/v1/designs/{design['id']}/change-sets").json()[0]
    now = parts_of(client.get(f"/api/v1/change-sets/{saved['id']}/download").content)
    assert set(now) == {"R1", "R2", "R4", "R5"}
    assert (now["R2"].locked, now["R2"].position.y, now["R2"].rotation) == (True, 9, 90)

    # On that revision there is nothing left to do, and only what is wrong is refused.
    latest = client.get(f"/api/v1/designs/{design['id']}").json()["current_revision"]["id"]
    again = {"revision_id": latest, "version": None}
    assert bring(**again, changes=mine[:3]).json() == {"changes": [], "refused": [], "notes": []}
    (no,) = bring(**again, changes=[edit(r3, x=1)]).json()["refused"]
    assert (no["target"]["label"], no["reason"]) == ("R3", "It isn't in this revision any more.")
    # It needs the current revision, the draft as it is, a revision of this design, and somebody who may edit.
    assert bring().json()["error"]["code"] == "base_not_current"
    assert bring(**{**again, "version": str(uuid.uuid4())}).json()["error"]["code"] == "draft_conflict"
    assert bring(**again, made_on=str(uuid.uuid4())).status_code == 404
    twice = [{**edit(r1), "kind": "remove_component"}, edit(r1, x=1)]
    assert bring(**again, changes=twice).json()["error"]["message"] == "R1 was deleted earlier and can't be changed."
    viewer = make_client()
    register(viewer, "bring-viewer@example.com")
    client.post(
        f"/api/v1/projects/{project['id']}/members", json={"email": "bring-viewer@example.com", "role": "viewer"}
    )
    body = {**again, "made_on": studio.revision_id, "changes": mine}
    assert viewer.post(f"{here.url}/bring-over", json=body).status_code == 403


def test_drafts_are_private_and_need_the_editor_role(client, make_client, setup):
    project, design, studio, parts = setup
    studio.send(0, ("Move R1", [edit(parts["R1"], x=6)]))
    people = {}
    for role in ("editor", "viewer"):
        people[role] = make_client()
        register(people[role], f"studio-{role}@example.com")
        client.post(f"/api/v1/projects/{project['id']}/members", json={"email": f"studio-{role}@example.com", "role": role})  # fmt: skip
    # Another editor works on a draft of their own and never sees this one.
    theirs = Studio(people["editor"], design["id"], studio.revision_id)
    assert theirs.get()["transactions"] == []
    assert theirs.send(0, ("Move R2", [edit(parts["R2"], x=16)])).status_code == 200
    assert [t["label"] for t in studio.get()["transactions"]] == ["Move R1"]
    params = {"revision_id": studio.revision_id}
    assert people["editor"].delete(studio.url, params=params).status_code == 204
    assert theirs.get()["version"] is None and len(studio.get()["transactions"]) == 1
    # A viewer may open the board, and nothing more.
    viewer = Studio(people["viewer"], design["id"], studio.revision_id)
    assert viewer.get()["transactions"] == []
    step = ("Move R2", [edit(parts["R2"], x=16)])
    for resp in (viewer.send(0, step), viewer.save(), people["viewer"].delete(studio.url, params=params)):
        assert resp.status_code == 403
    # A revision of somebody else's design isn't reachable through one of your own.
    stranger = make_client()
    register(stranger, "studio-stranger@example.com")
    own = stranger.post("/api/v1/projects", json={"name": "Own"}).json()
    mine = stranger.post("/api/v1/pcb/import", data={"project_id": own["id"]},
                         files={"file": ("o.kicad_pcb", board(), "application/octet-stream")}).json()["design"]  # fmt: skip
    crossed = Studio(stranger, mine["id"], studio.revision_id)
    assert crossed.send(0, step).status_code == 404
    # Nothing can be changed in an archived project, but nothing is lost either.
    client.post(f"/api/v1/projects/{project['id']}/archive")
    assert studio.send(1, step).json()["error"]["code"] == "project_archived"
    assert studio.save().json()["error"]["code"] == "project_archived"
    assert len(studio.get()["transactions"]) == 1
