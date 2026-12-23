"""The copper KiCad computes for zones: into the original file and the model, and when a save needs it.

The expected text is written by hand after KiCad's own writers (``pcb_plugin.cpp`` / ``pcb_io_kicad_sexpr.cpp``).
KiCad itself fills real boards in ``scripts/kicad_fill.py``.
"""

from __future__ import annotations

import io
import uuid
import zipfile

import pytest
from via_opt.changes import Change, ChangeKind, Target
from via_opt.export import export_changes, fill_board, zone_copper

from tests.engineering.test_board_object_editing import V7
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign
from via_pcb.zone_fill import read_copper

MM = 1_000_000
TRIANGLE = [3 * MM, 3 * MM, 37 * MM, 3 * MM, 37 * MM, 27 * MM]
SMALL = [30 * MM, 5 * MM, 31 * MM, 5 * MM, 31_250_100, 6 * MM]
OLD_FILL = V7[V7.index(b"    (filled_polygon") : V7.index(b"  )\n)\n")]
UNFILLED = V7.replace(OLD_FILL, b"").replace(b"(fill yes ", b"(fill ")

#: KiCad 5: the pen is part of the copper, a fill has no layer, and a copper layer can have a name of its own.
V5 = b"""(kicad_pcb (version 20171130) (host pcbnew 5.1.12)
  (layers
    (0 F.Cu signal)
    (1 ground signal)
    (2 In2.Cu signal)
    (31 solder signal)
    (44 Edge.Cuts user)
  )
  (net 0 "")
  (net 1 GND)
  (zone (net 1) (net_name GND) (layer ground) (tstamp 0) (hatch edge 0.508)
    (connect_pads (clearance 0.2))
    (min_thickness 0.25)
    (fill (arc_segments 32) (thermal_gap 0.508) (thermal_bridge_width 0.508))
    (polygon
      (pts
        (xy 0 0) (xy 40 0) (xy 40 30)
      )
    )
  )
  (zone (net 0) (net_name "") (layer solder) (tstamp 0) (hatch edge 0.508)
    (connect_pads (clearance 0.2))
    (min_thickness 0.25)
    (keepout (tracks not_allowed) (vias not_allowed) (copperpour not_allowed))
    (fill (arc_segments 32) (thermal_gap 0.508) (thermal_bridge_width 0.508))
    (polygon
      (pts
        (xy 0 0) (xy 5 0) (xy 5 5)
      )
    )
  )
)
"""


def parse(data: bytes) -> PCBDesign:
    return KiCadAdapter().parse(data, filename="board.kicad_pcb")


def archive(board: bytes, project: bool = True) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("p/b.kicad_pcb", board)
        zf.writestr("p/notes.txt", "kept")
        if project:
            zf.writestr("p/b.kicad_pro", "{}")
    return buf.getvalue()


def test_new_copper_takes_the_place_of_the_old():
    """Also a piece that nothing is connected to, which KiCad marks."""
    out = fill_board(V7, None, [[["B.Cu", False, TRIANGLE], ["B.Cu", True, SMALL]]])
    new = b"""    (filled_polygon
    \t(layer "B.Cu")
    \t(pts
    \t\t(xy 3 3) (xy 37 3) (xy 37 27)
    \t)
    )
    (filled_polygon
    \t(layer "B.Cu")
    \t(island)
    \t(pts
    \t\t(xy 30 5) (xy 31 5) (xy 31.2501 6)
    \t)
    )
"""
    assert out == V7.replace(OLD_FILL, new)
    (zone,) = parse(out).zones
    assert zone.filled and [f.corners() for f in zone.fills] == [
        [(3, 3), (37, 3), (37, 27)], [(30, 5), (31, 5), (31.2501, 6)]
    ]  # fmt: skip
    assert fill_board(out, None, [[["B.Cu", False, TRIANGLE], ["B.Cu", True, SMALL]]]) == out  # twice is the same


def test_a_zone_that_was_not_filled_says_that_it_is_now():
    out = fill_board(UNFILLED, None, [[["B.Cu", False, TRIANGLE]]])
    assert b"(fill yes (thermal_gap 0.4)" in out and out.count(b"(filled_polygon") == 1
    # Nothing fits inside: KiCad still calls it filled. VIA's model has no copper for it.
    empty = fill_board(V7, None, [[]])
    assert empty == V7.replace(OLD_FILL, b"")
    assert (parse(empty).zones[0].fills, parse(empty).zones[0].filled) == ([], False)


def test_copper_last_filled_by_kicad_5_loses_its_pen():
    """Without ``filled_areas_thickness`` KiCad 6 and later take the edge of a fill as drawn with a pen."""
    old = V7.replace(b" (filled_areas_thickness no)", b"")
    assert parse(old).zones[0].fills[0].stroke == 0.25
    out = fill_board(old, None, [[["B.Cu", False, TRIANGLE]]])
    assert b"(min_thickness 0.25)\n    (filled_areas_thickness no)\n" in out
    assert parse(out).zones[0].fills[0].stroke == 0


def test_kicad_5_boards_get_copper_as_kicad_5_stores_it():
    """KiCad's own names of the layers belong to the board's: In1.Cu is the one called "ground" here."""
    out = fill_board(V5, None, [[["In1.Cu", False, TRIANGLE]], []])
    new = b"""    )
    (filled_polygon
    \t(pts
    \t\t(xy 3 3) (xy 37 3) (xy 37 27)
    \t)
    )
  )
  (zone (net 0)"""
    assert out == V5.replace(b"    )\n  )\n  (zone (net 0)", new).replace(b"(fill (arc", b"(fill yes (arc", 1)
    zone, keepout = parse(out).zones
    assert [(f.layer, f.stroke) for f in zone.fills] == [("ground", 0.25)] and not keepout.fills


@pytest.mark.parametrize("copper", [
    None, [], [[], []], [None], [[None]], [[["B.Cu", False]]],
    [[["F.Cu", False, TRIANGLE]]],  # the zone isn't on that layer
    [[["B.Cu", False, TRIANGLE[:4]]]], [[["B.Cu", False, TRIANGLE[:5]]]], [[["B.Cu", False, "123456"]]],
    [[["B.Cu", False, [0.5] * 6]]], [[["B.Cu", False, [True] * 6]]], [[["B.Cu", False, [10**12] * 6]]],
    [[[["B.Cu"], False, TRIANGLE]]],
])  # fmt: skip
def test_copper_that_does_not_belong_to_the_board_is_refused(copper):
    with pytest.raises(ValueError, match="KiCad"):
        fill_board(V7, None, copper)


def test_a_keep_out_area_never_gets_copper():
    with pytest.raises(ValueError, match="doesn't fit"):
        read_copper(parse(V5), [[], [["B.Cu", False, TRIANGLE]]])


def test_in_a_project_archive_only_the_board_changes():
    copper = [[["B.Cu", False, TRIANGLE]]]
    with zipfile.ZipFile(io.BytesIO(fill_board(archive(V7), "p.zip", copper))) as zf:
        assert zf.namelist() == ["p/b.kicad_pcb", "p/notes.txt", "p/b.kicad_pro"]
        assert zf.read("p/b.kicad_pcb") == fill_board(V7, None, copper) and zf.read("p/notes.txt") == b"kept"


def test_the_copper_for_the_screen_is_the_model_s():
    """In steps of 0.1 µm, like in the normalized design."""
    ((fill,),) = zone_copper(archive(V7), "p.zip", [[["B.Cu", False, TRIANGLE]]])
    assert fill == {"layer": "B.Cu", "path": [30_000, 30_000, 340_000, 0, 0, 240_000], "stroke": 0.0}
    ((fill,), none) = zone_copper(V5, None, [[["In1.Cu", False, TRIANGLE]], []])
    assert (fill["layer"], fill["stroke"], none) == ("ground", 0.25, [])


# ------------------------------------------------------------------------ when is it needed?

ZONE, CIRCLE, EDGE, TEXT = (f"00000000-0000-4000-8000-0000000000{x}" for x in ("c1", "d1", "e1", "f1"))


def change(kind: str, tid: str | None = None, **after) -> Change:
    noun = kind.split("_")[1]
    target = Target(kind=noun, id=tid or str(uuid.uuid4()))
    return Change(kind=ChangeKind(kind), target=target, before={}, after=after, reason="test")


TRACK = {"start": {"x": 5, "y": 5}, "end": {"x": 9, "y": 5}, "width": 0.2, "layer": "B.Cu", "net": "SIG"}
AREA = {"outline": [[10, 10], [20, 10], [20, 20]], "layers": ["B.Cu"]}
KEEPOUT = {"tracks": False, "vias": True, "pads": True, "copper_pour": False, "footprints": True}
FILL = change("fill_zones", "zones")


@pytest.mark.parametrize(("changes", "needed"), [
    ([change("add_track", **TRACK)], True),
    ([change("edit_graphic", EDGE, points=[[0, 0], [41, 0]])], True),
    ([change("remove_graphic", EDGE)], True),
    ([change("edit_text", TEXT, layer="B.Cu")], True),
    ([change("edit_zone", ZONE, clearance=0.5)], True),
    ([change("add_zone", **AREA, keepout=KEEPOUT)], True),
    ([change("set_copper_layer_count", "stackup", count=4)], True),
    # Not on copper, nor on what copper keeps away from.
    ([change("edit_text", TEXT, x=20.0)], False),
    ([change("edit_graphic", CIRCLE, points=[[5, 5], [7, 5]]), change("remove_text", TEXT)], False),
    ([change("edit_zone", ZONE, name="Ground plane", locked=True), change("edit_graphic", EDGE, locked=True)], False),
    ([change("edit_layer", "F.Cu", user_name="Top")], False),
    # Nothing is left to fill.
    ([change("remove_zone", ZONE), change("add_track", **TRACK)], False),
    ([change("remove_zone", ZONE), FILL], False),
])  # fmt: skip
def test_filled_zones_are_filled_again_when_their_copper_changes(changes, needed):
    # With the project file KiCad knows the clearances. Without it the user has to want KiCad's default ones.
    bare, project = export_changes(V7, None, changes), export_changes(archive(V7), "p.zip", changes)
    assert (bare.fill, bare.rules) == ("ask" if needed else "no", "defaults")
    assert (project.fill, project.rules) == ("yes" if needed else "no", "project")
    assert export_changes(archive(V7, project=False), "p.zip", changes).fill == bare.fill
    if changes[-1] is not FILL and changes[0].kind != ChangeKind.REMOVE_ZONE:
        assert export_changes(V7, None, [*changes, FILL]).fill == "yes"


def test_zones_that_were_not_filled_stay_so_until_one_is_drawn_or_changed():
    assert export_changes(archive(UNFILLED), "p.zip", [change("add_track", **TRACK)]).fill == "no"
    assert export_changes(archive(UNFILLED), "p.zip", [change("add_zone", **AREA, keepout=KEEPOUT)]).fill == "no"
    assert export_changes(archive(UNFILLED), "p.zip", [change("edit_zone", ZONE, priority=1)]).fill == "yes"
    drawn = change("add_zone", **AREA)
    result = export_changes(archive(UNFILLED), "p.zip", [drawn])
    assert (result.fill, result.zones) == ("yes", [ZONE, drawn.target.id])  # in the order of the file


def test_a_kicad_5_board_has_its_rules_with_it():
    result = export_changes(V5, None, [change("add_zone", **{**AREA, "layers": ["ground"]})])
    assert (result.fill, result.rules, len(result.zones)) == ("yes", "board", 3)


def test_asking_for_the_filling_changes_nothing_by_itself():
    result = export_changes(V7, None, [FILL])
    assert (result.data, result.applied, result.refused, result.fill) == (V7, [0], [], "yes")
