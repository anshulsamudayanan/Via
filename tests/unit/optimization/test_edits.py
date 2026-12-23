"""What Studio does for a change of the optimizer gives the board the optimizer checked."""

from __future__ import annotations

from pathlib import Path

import pytest
from via_opt import Change, ChangeKind, Objective, Target, apply, as_edits, optimize
from via_opt.export import compare

from tests.engineering.synthetic import Board
from via_pcb import parse_pcb
from via_pcb.models import Graphic, Point

FIXTURES = Path(__file__).parents[2] / "engineering" / "fixtures"
RECT = {"min_x": 2.0, "min_y": 1.0, "max_x": 30.0, "max_y": 25.0}


def design(board: Board):
    return parse_pcb(board.bytes(), filename="board.kicad_pcb")


def change(kind: str, target: str, noun: str = "outline", **after) -> Change:
    return Change(kind=ChangeKind(kind), target=Target(kind=noun, id=target), before={}, after=after, reason="why")


def small() -> Board:
    b = Board().footprint("R1", 5, 5, [{"net": "A"}])
    return b.track((5, 5), (15, 5), 0.25, "A").via((15, 5), 0.8, 0.4, "A")


@pytest.mark.parametrize(("noun", "kind", "as_kind", "after"), [
    ("components", "move_component", "edit_component", {"x": 9.0, "y": 8.0}),
    ("components", "rotate_component", "edit_component", {"rotation": 90.0}),
    ("tracks", "set_track_width", "edit_track", {"width": 0.4}),
    ("vias", "set_via_size", "edit_via", {"diameter": 0.9, "drill": 0.5}),
])  # fmt: skip
def test_one_object_gets_the_same_values(noun, kind, as_kind, after):
    d = design(small())
    obj = getattr(d, noun)[0]
    asked = change(kind, obj.id, noun.rstrip("s"), **after)
    (edit,) = as_edits(d, asked)
    assert (edit.kind.value, edit.target.id, edit.after, edit.reason) == (as_kind, obj.id, after, "why")
    assert edit.before.keys() == after.keys() and edit.before != after  # read from the board
    assert compare(apply(d, [asked]), apply(d, [edit])) == []


def test_each_line_of_the_outline_stays_the_side_it_is():
    d = parse_pcb(FIXTURES / "via_reference_v8.kicad_pcb")
    want = {"min_x": 101.0, "min_y": 99.0, "max_x": 149.0, "max_y": 128.5}
    edits = as_edits(d, change("set_outline_rect", "Edge.Cuts", **want))
    lines = {g.id: [(p.x, p.y) for p in g.points] for g in d.outline.graphics}
    # Four lines from (100, 100) to (150, 130): every end goes to the corner of the new outline it is next to.
    to = {(100.0, 100.0): [101.0, 99.0], (150.0, 100.0): [149.0, 99.0],
          (150.0, 130.0): [149.0, 128.5], (100.0, 130.0): [101.0, 128.5]}  # fmt: skip
    assert len(edits) == 4 and {e.kind.value for e in edits} == {"edit_graphic"}
    assert [[list(p) for p in e.after["points"]] for e in edits] == [[to[p] for p in lines[e.target.id]] for e in edits]
    after = apply(d, edits).outline
    assert (after.closed, after.bbox.model_dump(), after.area) == (True, want, pytest.approx(48 * 29.5))


def test_a_rectangle_stays_one_and_what_is_left_over_goes():
    d = design(small())
    (rect,) = d.outline.graphics
    line = Graphic(kind="line", layer="Edge.Cuts", points=[Point(x=0, y=0), Point(x=40, y=0)], id="twice")
    d.outline.graphics = [line, rect]
    edits = as_edits(d, change("set_outline_rect", "Edge.Cuts", **RECT))
    assert [(e.kind.value, e.target.id) for e in edits] == [("remove_graphic", "twice"), ("edit_graphic", rect.id)]
    after = apply(d, edits).outline
    assert (len(after.graphics), after.closed, after.bbox.model_dump()) == (1, True, RECT)


def test_an_outline_studio_cannot_take_is_refused_with_the_reason():
    d = design(small())
    asked = change("set_outline_rect", "Edge.Cuts", **RECT)
    corners = [Point(x=0, y=0), Point(x=40, y=0), Point(x=40, y=30), Point(x=0, y=30)]
    d.outline.graphics = [Graphic(kind="polygon", layer="Edge.Cuts", points=corners, id="p")]
    with pytest.raises(ValueError, match="isn't made of lines or a rectangle"):
        as_edits(d, asked)
    d.components[0].graphics = [Graphic(kind="rect", layer="Edge.Cuts", points=[corners[0], corners[2]])]
    d.outline.graphics = list(d.components[0].graphics)
    with pytest.raises(ValueError, match="belongs to a footprint"):
        as_edits(d, asked)


def test_every_change_the_optimizer_makes_here_can_be_taken():
    board = small().footprint("R2", 30, 20, [{"net": "A"}]).footprint("J1", 6, 9, [{"net": "A"}])
    board.via((20, 5), 0.3, 0.2, "A")
    d = design(board)
    result = optimize(d, list(Objective))
    assert {c.key for c in result.candidates} >= {"outline_fit", "placement_ratsnest", "via_standardization"}
    for c in result.candidates:
        edits = [e for ch in c.changes for e in as_edits(d, ch)]
        mine, theirs = apply(d, edits), apply(d, c.changes)
        assert mine.outline.bbox == theirs.outline.bbox
        mine.outline = theirs.outline  # drawn with other lines, to the same shape
        assert compare(theirs, mine) == [], c.key
