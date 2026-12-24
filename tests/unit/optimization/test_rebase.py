"""Edits made on one revision, for another one. Boards and expected values are written out by hand."""

from __future__ import annotations

import sys
from pathlib import Path

from via_opt import rebase
from via_opt.changes import Change, apply, resolve

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign

sys.path.insert(0, str(Path(__file__).parents[2] / "engineering"))
from synthetic import Board

from tests.unit.optimization.test_changes import NEW, add, ch, edit, track, xy

FOUR = ("F.Cu", "In1.Cu", "In2.Cu", "B.Cu")


def board(copper: tuple[str, ...] = ("F.Cu", "B.Cu")) -> PCBDesign:
    b = (
        Board(copper=copper)
        .footprint("R1", 10, 10, [{"num": "1", "at": (-1, 0), "net": "A"}, {"num": "2", "at": (1, 0), "net": "B"}],
                   props={"Value": "10k"})
        .footprint("R2", 20, 10, [{"num": "1", "at": (-1, 0), "net": "B"}, {"num": "2", "at": (1, 0)}])
        .track((11, 10), (19, 10), 0.25, "B")
        .zone("A", "B.Cu", [(0, 0), (10, 0), (10, 10)])
    )  # fmt: skip
    return KiCadAdapter().parse(b.bytes(), filename="board.kicad_pcb")


def labelled(change: Change, label: str) -> Change:
    change.target.label = label
    return change


def said(remarks) -> list[tuple[str, str]]:
    return [(c.target.name, why) for c, why in remarks]


def test_edits_fit_when_the_other_revision_has_changed_something_else():
    old = board()
    r1, r2 = (c.id for c in old.components)
    # Since then R1 has moved and R2 has got a value. The edits are to R1's value and to where R2 is.
    new = apply(old, [edit(r1, x=12.0, y=8.0), edit(r2, value="1k")])
    made, refused, notes = rebase(old, new, [edit(r1, value="22k"), edit(r2, x=25.0)])
    assert [(c.target.id, c.after, c.before) for c in made] == [
        (r1, {"value": "22k"}, {"value": "10k"}),
        (r2, {"x": 25.0}, {"x": 20.0}),
    ]
    assert (refused, notes) == ([], [])
    now = {c.id: c for c in apply(new, made).components}
    assert (now[r1].position.x, now[r1].value, now[r2].position.x, now[r2].value) == (12, "22k", 25, "1k")


def test_what_both_have_changed_is_said_and_the_edit_counts():
    old = board()
    r1, r2 = (c.id for c in old.components)
    [t], [z] = old.tracks, old.zones
    new = apply(old, [edit(r1, x=12.0, rotation=90.0, value="1k"), edit(r2, x=21.0, y=11.0),
                      track("edit", t.id, width=0.5), ch("edit_zone", z.id, {"priority": 3}, "zone")])  # fmt: skip
    changes = [
        labelled(edit(r1, x=30.0, y=10.0, rotation=90.0, value="22k"), "R1"),  # turned the same way there
        labelled(ch("remove_component", r2, {}), "R2"),
        labelled(track("edit", t.id, end=xy(18, 10)), "Track"),  # another value of the same track
        labelled(ch("edit_zone", z.id, {"priority": 2, "min_thickness": 0.3}, "zone"), "Zone"),
    ]
    made, refused, notes = rebase(old, new, changes)
    assert refused == []
    assert [c.after for c in made] == [
        {"x": 30.0, "value": "22k"},  # y and the rotation are the same already
        {},
        {"end": xy(18, 10)},
        {"priority": 2, "min_thickness": 0.3},
    ]
    assert said(notes) == [
        ("R1", "position and value changed in this revision too, and your edit replaces that"),
        ("R2", "position changed in this revision too, and your edit removes it"),
        ("Zone", "priority changed in this revision too, and your edit replaces that"),
    ]


def test_what_is_gone_or_done_there_is_no_edit_any_more():
    old = board()
    r1, r2 = (c.id for c in old.components)
    [t] = old.tracks
    new = apply(old, [ch("remove_component", r2, {}), track("remove", t.id), edit(r1, value="22k")])
    changes = [
        labelled(edit(r2, x=25.0), "R2"),
        labelled(add(r2, "R3"), "R3"),
        track("remove", t.id),  # nothing to do and nothing to say
        edit(r1, value="22k"),
        ch("fill_zones", "zones", {}, "zones"),
    ]
    made, refused, notes = rebase(old, new, changes)
    assert (made, notes) == ([], [])
    assert said(refused) == [
        ("R2", "it isn't in this revision any more"),
        ("R3", "the part it is a copy of isn't in this revision"),
    ]


def test_a_new_part_gets_the_next_reference_when_its_own_is_taken():
    old = board()
    r1, r2 = (c.id for c in old.components)
    other = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a02"
    new = apply(old, [add(r1, "R3", other), edit(r2, reference="R9")])
    made, refused, notes = rebase(old, new, [add(r1, "R3", value="33k"), edit(r1, reference="R4")])
    assert refused == []
    assert [(c.target.id, c.after["reference"]) for c in made] == [(NEW, "R10"), (r1, "R4")]
    assert made[0].after["value"] == "33k"
    assert said(notes) == [("R10", "it was called R3, which another part is by now")]
    # A part that is there already can't take a reference that is in use. All else that fits is made.
    made, refused, _ = rebase(old, new, [labelled(edit(r1, reference="R9", x=1.0), "R1"), edit(r2, x=2.0)])
    assert [c.target.id for c in made] == [r2]
    assert said(refused) == [("R1", "R9 is already used by another component")]


def test_what_was_added_from_another_tab_meanwhile_is_edited():
    old = board()
    r1 = old.components[0].id
    new = apply(old, [add(r1, "R3"), edit(r1, value="1k")])
    assert rebase(old, new, [add(r1, "R3")]) == ([], [], [])
    made, refused, notes = rebase(old, new, [labelled(add(r1, "R3", x=7.0), "R3")])
    assert [(c.kind, c.after) for c in made] == [("edit_component", {"x": 7.0})]
    assert refused == []
    assert said(notes) == [("R3", "position changed in this revision too, and your edit replaces that")]


def test_nets_and_layers_have_to_be_there():
    old = board(FOUR)
    r1 = old.components[0].id
    new = apply(old, [track("add", NEW, start=xy(1, 1), end=xy(5, 1), width=0.2, layer="In1.Cu"),
                      ch("edit_layer", "In2.Cu", {"user_name": "GND"}, "layer")])  # fmt: skip
    new.nets = [n for n in new.nets if n.name != "A"]
    other = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a03"
    changes = [
        ch("set_copper_layer_count", "stackup", {"count": 2}, "stackup"),
        track("add", other, start=xy(1, 2), end=xy(5, 2), width=0.2, layer="F.Cu", net="A"),
        ch("edit_layer", "B.Cu", {"user_name": "GND"}, "layer"),
        edit(r1, x=3.0),
    ]
    made, refused, notes = rebase(old, new, changes)
    assert [(c.target.id, c.after) for c in made] == [(r1, {"x": 3.0})]
    assert {c.target.id: why for c, why in refused} == {
        "stackup": "In1.Cu and In2.Cu can't go while something is on it: 1 track",
        other: "the board has no net called A",
        "B.Cu": "GND is already the name of another layer",
    }
    assert notes == []


def test_a_revision_that_is_the_same_takes_everything():
    old = board(FOUR)
    r1, r2 = (c.id for c in old.components)
    changes = [edit(r1, x=1.0), edit(r2, reference="R7"), add(r1, "R2"), ch("remove_zone", old.zones[0].id, {}, "zone")]
    assert rebase(old, old, changes) == (resolve(old, changes), [], [])
