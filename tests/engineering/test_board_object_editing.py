"""Editing zones, keep-outs, drawings, the outline, texts and layers in the original KiCad file.

What VIA writes is compared with text written by hand after KiCad's own writer of each version
(``pcb_plugin.cpp`` / ``pcb_io_kicad_sexpr.cpp``). ``scripts/kicad_compare.py`` has KiCad 5 to 9 open the results
and say what they read.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from via_opt.changes import Change, ChangeKind, Target, apply, collapse, own_edges, resolve, without_noops
from via_opt.export import ExportVerificationError, export_changes

from tests.engineering.synthetic import Board
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign

HERE = Path(__file__).parent
EVERYTHING = (HERE / "fixtures/via_everything_v9.kicad_pcb").read_bytes()
FEATURES = (HERE / "fixtures/via_features_v9.kicad_pcb").read_bytes()
REFERENCE = (HERE / "fixtures/via_reference_v8.kicad_pcb").read_bytes()
LEGACY = (HERE / "fixtures/via_legacy_v5.kicad_pcb").read_bytes()
MANIFEST = json.loads((HERE / "real_fixtures.json").read_text())
REAL = [fx["file"] for fx in MANIFEST["fixtures"] if fx["file"].endswith(".kicad_pcb")]
A = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a01"
B = "0b8b9c1e-2f55-4a0c-8d51-55f6a1c2d302"
BOX = [(1.0, 1.0), (9.0, 1.0), (9.0, 9.0), (1.0, 9.0)]

#: A KiCad 7 board as its writer lays it out, with a zone and a text of every kind of setting.
V7 = b"""(kicad_pcb (version 20221018) (generator pcbnew)

  (general
    (thickness 1.6)
  )

  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (37 "F.SilkS" user "F.Silkscreen")
    (44 "Edge.Cuts" user)
  )

  (net 0 "")
  (net 1 "GND")
  (net 2 "SIG")

  (gr_line (start 0 0) (end 40 0)
    (stroke (width 0.05) (type dash)) (layer "Edge.Cuts") (tstamp 00000000-0000-4000-8000-0000000000e1))
  (gr_line (start 40 0) (end 40 30)
    (stroke (width 0.05) (type solid)) (layer "Edge.Cuts") (tstamp 00000000-0000-4000-8000-0000000000e2))
  (gr_line (start 40 30) (end 0 0)
    (stroke (width 0.05) (type solid)) (layer "Edge.Cuts") (tstamp 00000000-0000-4000-8000-0000000000e3))
  (gr_circle (center 5 5) (end 6 5)
    (stroke (width 0.1) (type solid)) (fill none) (layer "F.SilkS") (tstamp 00000000-0000-4000-8000-0000000000d1))
  (gr_text "Rev A" (at 10 4) (layer "F.SilkS") (tstamp 00000000-0000-4000-8000-0000000000f1)
    (effects (font (size 1 1) (thickness 0.15) bold) (justify left))
  )

  (zone (net 1) (net_name "GND") (layer "B.Cu") (tstamp 00000000-0000-4000-8000-0000000000c1) (name "Ground") (hatch edge 0.508)
    (priority 3)
    (connect_pads yes (clearance 0.3))
    (min_thickness 0.25) (filled_areas_thickness no)
    (fill yes (thermal_gap 0.4) (thermal_bridge_width 0.6) (smoothing chamfer) (radius 1) (island_removal_mode 1) (island_area_min 10))
    (polygon
      (pts
        (xy 2 2)
        (xy 38 2)
        (xy 38 28)
      )
    )
    (filled_polygon
      (layer "B.Cu")
      (pts
        (xy 2.3 2.3)
        (xy 37.7 2.3)
        (xy 37.7 27.7)
      )
    )
  )
)
"""  # noqa: E501


def parse(data: bytes) -> PCBDesign:
    return KiCadAdapter().parse(data, filename="board.kicad_pcb")


def ch(kind: str, tid: str | None = "stackup", **after) -> Change:
    where = Target(kind="stackup" if "count" in kind else kind.split("_")[1], id=tid or "", label=None)
    return Change(kind=ChangeKind(kind), target=where, before={}, after=after, reason="test")


def export(data: bytes, *changes: Change) -> bytes:
    """Check, patch and verify, like saving in Studio; every change has to go in."""
    result = export_changes(data, None, without_noops(resolve(parse(data), collapse(list(changes)))))
    assert result.refused == []
    return result.data


def swapped(data: bytes, *pairs: tuple[str, str]) -> bytes:
    text = data.decode()
    for old, new in pairs:
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    return text.encode()


def without(data: bytes, start: str, end: str) -> bytes:
    """``data`` without the lines from the one that is ``start`` to the next one that is ``end``."""
    lines = data.decode().split("\n")
    a = lines.index(start)
    b = lines.index(end, a)
    return "\n".join([*lines[:a], *lines[b + 1 :]]).encode()


# ------------------------------------------------------------------------------- zones


def test_a_name_or_a_lock_leaves_the_copper_of_a_zone():
    z = parse(V7).zones[0]
    out = export(V7, ch("edit_zone", z.id, name="", locked=True))
    assert out == swapped(V7, ("(zone (net 1)", "(zone locked (net 1)"), (' (name "Ground")', ""))
    assert parse(out).zones[0].filled


def test_a_zone_that_changes_loses_its_fill_and_nothing_else():
    z = parse(V7).zones[0]
    out = export(
        V7,
        ch(
            "edit_zone", z.id, net="SIG", layers=["F.Cu"], priority=0, clearance=0.5, pad_connection="thermal",
            min_thickness=0.2, thermal_gap=0.35, thermal_bridge=0.7, smoothing="fillet", smoothing_radius=0.8,
            islands="below_area", island_area=4.0,
        ),
    )  # fmt: skip
    assert out == swapped(
        without(V7, "    (filled_polygon", "    )"),
        ('(net 1) (net_name "GND") (layer "B.Cu")', '(net 2) (net_name "SIG") (layer "F.Cu")'),
        ("\n    (priority 3)", ""),
        ("(connect_pads yes (clearance 0.3))", "(connect_pads (clearance 0.5))"),
        ("(min_thickness 0.25)", "(min_thickness 0.2)"),
        ("(fill yes (thermal_gap 0.4) (thermal_bridge_width 0.6) (smoothing chamfer) (radius 1)",
         "(fill (thermal_gap 0.35) (thermal_bridge_width 0.7) (smoothing fillet) (radius 0.8)"),
        ("(island_removal_mode 1) (island_area_min 10)", "(island_removal_mode 2) (island_area_min 4)"),
    )  # fmt: skip
    after = parse(out).zones[0]
    assert (after.filled, after.fills) == (False, [])


def test_settings_go_back_to_what_kicad_does_not_write():
    """KiCad leaves out what is the default: no smoothing, islands always removed."""
    z = parse(V7).zones[0]
    out = export(V7, ch("edit_zone", z.id, smoothing="none", islands="always")).decode()
    assert "(fill (thermal_gap 0.4) (thermal_bridge_width 0.6))" in out


def test_a_new_outline_with_cut_outs():
    z = parse(V7).zones[0]
    corners = [(2.0, 2.0), (38.0, 2.0), (38.0, 28.0), (30.0, 28.0)]
    hole = [(30.0, 5.0), (35.0, 5.0), (35.0, 9.0)]
    out = export(V7, ch("edit_zone", z.id, outline=corners, holes=[hole]))
    old = "    (polygon\n      (pts\n        (xy 2 2)\n        (xy 38 2)\n        (xy 38 28)\n      )\n    )\n"
    new = (
        "    (polygon (pts\n    \t(xy 2 2) (xy 38 2) (xy 38 28) (xy 30 28)\n    ))\n"
        "    (polygon (pts\n    \t(xy 30 5) (xy 35 5) (xy 35 9)\n    ))\n"
    )
    assert out == swapped(without(V7, "    (filled_polygon", "    )"), (old, new), ("(fill yes ", "(fill "))
    after = parse(out).zones[0]
    # 36 x 26 / 2 and the triangle (38, 28) (30, 28) (2, 2): 8 x 26 / 2. VIA counts the outline, not the cut-outs.
    assert after.area == 468 + 104 and [(p.x, p.y) for p in after.holes[0]] == hole
    assert parse(export(out, ch("edit_zone", after.id, holes=[]))).zones[0].holes == []


def test_a_zone_with_rounded_edges_moves_as_a_whole():
    arc = "(arc (start 38 2) (mid 51 15) (end 38 28))"  # half a circle around (38, 15)
    data = swapped(V7, ("        (xy 38 2)\n        (xy 38 28)\n", f"        {arc}\n"))
    z = parse(data).zones[0]
    assert z.arcs and len(z.outline) > 10  # the arc is a row of short lines for VIA
    moved = [(p.x + 1.5, p.y - 0.25) for p in z.outline]
    out = export(data, ch("edit_zone", z.id, outline=moved))
    assert "(xy 3.5 1.75)\n        (arc (start 39.5 1.75) (mid 52.5 14.75) (end 39.5 27.75))" in out.decode()
    with pytest.raises(ValueError, match="only move it as a whole"):
        export(data, ch("edit_zone", z.id, outline=[*moved[:-1], (0.0, 0.0)]))


def test_new_zones_in_every_format():
    copper = ch(
        "add_zone", A, outline=BOX, layers=["F.Cu"], net="GND", clearance=0.2, min_thickness=0.3, thermal_gap=0.4,
        thermal_bridge=0.45, pad_connection="solid", priority=2, smoothing="fillet", smoothing_radius=0.5,
    )  # fmt: skip
    rules = {"tracks": False, "vias": True, "pads": True, "copper_pour": False, "footprints": True}
    area = ch("add_zone", B, outline=BOX, layers=["F.Cu", "B.Cu"], keepout=rules)
    fill = "(thermal_gap 0.4) (thermal_bridge_width 0.45) (smoothing fillet) (radius 0.5)"
    plain = "(thermal_gap 0.5) (thermal_bridge_width 0.5)"

    out = export(REFERENCE, copper, area).decode()
    end = "\n)\n"
    assert REFERENCE.decode().endswith("\t)" + end)
    assert (
        out
        == REFERENCE.decode()[: -len(end)]
        + f"""
	(zone
		(net 3)
		(net_name "GND")
		(layer "F.Cu")
		(hatch edge 0.5)
		(priority 2)
		(connect_pads yes (clearance 0.2))
		(min_thickness 0.3)
		(filled_areas_thickness no)
		(fill {fill})
		(polygon (pts
			(xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9)
		))
		(uuid "{A}")
	)
	(zone
		(net 0)
		(net_name "")
		(layers "F.Cu" "B.Cu")
		(hatch edge 0.5)
		(connect_pads (clearance 0))
		(min_thickness 0.25)
		(filled_areas_thickness no)
		(keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
		(fill {plain})
		(polygon (pts
			(xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9)
		))
		(uuid "{B}")
	)"""
        + end
    )

    corners = "(polygon (pts\n\t(xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9)\n))"
    behind = "\n  )\n)\n"
    out = export(V7, copper, area)
    assert out.decode() == V7.decode()[: -len(behind)] + "\n  )" + (
        f'\n  (zone (net 1) (net_name "GND") (layer "F.Cu") (hatch edge 0.5) (priority 2)'
        f" (connect_pads yes (clearance 0.2)) (min_thickness 0.3) (filled_areas_thickness no) (fill {fill})"
        f" {corners} (tstamp {A}))"
        f'\n  (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (hatch edge 0.5) (connect_pads (clearance 0))'
        f" (min_thickness 0.25) (filled_areas_thickness no) (keepout (tracks not_allowed) (vias allowed) (pads allowed)"
        f" (copperpour not_allowed) (footprints allowed)) (fill {plain}) {corners} (tstamp {B}))"
    ) + "\n)\n"  # fmt: skip

    # KiCad 5 has a keep-out on several layers, but no rules for pads and footprints, and no names or island settings.
    out = export(LEGACY, copper, area)
    last = "(segment (start 10 2.38) (end 20 2.38) (width 0.25) (layer F.Cu) (net 2))"
    assert out == swapped(LEGACY, (last, last + (
        f'\n  (zone (net 1) (net_name "GND") (layer F.Cu) (hatch edge 0.5) (priority 2)'
        f" (connect_pads yes (clearance 0.2)) (min_thickness 0.3) (fill (arc_segments 32) {fill})"
        f" {corners} (tstamp 6F1D3C52))"
        f'\n  (zone (net 0) (net_name "") (layers F.Cu B.Cu) (hatch edge 0.5) (connect_pads (clearance 0))'
        f" (min_thickness 0.25) (keepout (tracks not_allowed) (vias allowed) (copperpour not_allowed))"
        f" (fill (arc_segments 32) {plain}) {corners} (tstamp 0B8B9C1E))"
    )))  # fmt: skip


def test_a_long_outline_is_written_in_short_lines():
    """KiCad refuses lines of more than a million characters."""
    ring = [(x / 10, 0.0) for x in range(2000)] + [(200.0, 100.0)]
    out = export(REFERENCE, ch("add_zone", A, outline=ring, layers=["F.Cu"])).decode()
    assert max(len(line) for line in out.split("\n")) < 200 and out.count("(xy ") > 2001


def test_keep_out_rules_change_and_the_area_goes():
    d = parse(FEATURES)
    area = d.zones[1]
    allowed = {"tracks": True, "vias": False, "pads": True, "copper_pour": True, "footprints": False}
    out = parse(export(FEATURES, ch("edit_zone", area.id, keepout=allowed))).zones[1]
    assert out.keepout_rules is not None and out.keepout_rules.model_dump() == allowed
    assert [z.id for z in parse(export(FEATURES, ch("remove_zone", area.id))).zones] == [d.zones[0].id]


# ------------------------------------------------------------------ drawings and the outline


def test_changing_drawings_in_kicad7_format():
    d = parse(V7)
    line, circle = own_edges(d)[0], d.graphics[0]
    out = export(
        V7,
        ch("edit_graphic", line.id, points=[(0.0, 0.0), (41.5, 0.0)], width=0.1),
        ch("edit_graphic", circle.id, points=[(5.0, 6.0), (8.0, 6.0)], filled=True, width=0.0, locked=True),
    )
    assert out == swapped(
        V7,
        ("(gr_line (start 0 0) (end 40 0)\n    (stroke (width 0.05) (type dash))",
         "(gr_line (start 0 0) (end 41.5 0)\n    (stroke (width 0.1) (type dash))"),
        ("(gr_circle (center 5 5) (end 6 5)\n    (stroke (width 0.1) (type solid)) (fill none)",
         "(gr_circle locked (center 5 6) (end 8 6)\n    (stroke (width 0) (type solid)) (fill solid)"),
    )  # fmt: skip


def test_changing_drawings_in_kicad9_format():
    edge = own_edges(parse(EVERYTHING))[0]
    out = export(EVERYTHING, ch("edit_graphic", edge.id, points=[(30.0, 30.0), (105.0, 72.5)], locked=True))
    assert out == swapped(
        EVERYTHING,
        ("\t\t(start 30 30)\n\t\t(end 100 70)\n", "\t\t(start 30 30)\n\t\t(end 105 72.5)\n"),
        ('\t\t(layer "Edge.Cuts")\n\t\t(uuid "00000000-0000-4000-8000-000000009001")',
         '\t\t(locked yes)\n\t\t(layer "Edge.Cuts")\n\t\t(uuid "00000000-0000-4000-8000-000000009001")'),
    )  # fmt: skip
    after = parse(out)
    assert after.outline.closed and (after.stats.board_width, after.stats.board_height) == (75.0, 42.5)


def test_an_arc_of_kicad5_is_a_centre_a_start_and_an_angle():
    """The fixture's arc turns 90 degrees around (35, 5), from (35, 0) to (40, 5)."""
    arc = own_edges(parse(LEGACY))[1]
    assert [(p.x, p.y) for p in (arc.points[0], arc.points[2])] == [(35, 0), (40, 5)]
    # The other way round, half a circle around (35, 10): from (35, 5) over (30, 10) to (35, 15).
    out = export(LEGACY, ch("edit_graphic", arc.id, points=[(35.0, 5.0), (30.0, 10.0), (35.0, 15.0)]))
    assert out == swapped(
        LEGACY, ("(gr_arc (start 35 5) (end 35 0) (angle 90)", "(gr_arc (start 35 10) (end 35 5) (angle -180)")
    )


def test_new_drawings_in_every_format():
    one, two, three = (f"00000000-0000-0000-0000-00000000000{i}" for i in (1, 2, 3))
    half = [(1.0, 1.0), (2.0, 2.0), (3.0, 1.0)]
    made = [
        ch("add_graphic", one, shape="line", points=[(1.0, 1.0), (2.0, 1.0)], width=0.1, layer="F.Cu"),
        ch("add_graphic", two, shape="polygon", points=BOX, width=0.0, layer="F.SilkS", filled=True),
        ch("add_graphic", three, shape="arc", points=half, width=0.2, layer="Edge.Cuts"),
    ]
    corners = "(xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9)"
    out = export(EVERYTHING, *made).decode()
    behind = '\t\t(uuid "00000000-0000-4000-8000-000000009001")\n\t)\n'
    assert out == EVERYTHING.decode().replace(
        behind,
        behind
        + f"""	(gr_line
		(start 1 1)
		(end 2 1)
		(stroke (width 0.1) (type solid))
		(layer "F.Cu")
		(uuid "{one}")
	)
	(gr_poly
		(pts
			{corners}
		)
		(stroke (width 0) (type solid))
		(fill yes)
		(layer "F.SilkS")
		(uuid "{two}")
	)
	(gr_arc
		(start 1 1)
		(mid 2 2)
		(end 3 1)
		(stroke (width 0.2) (type solid))
		(layer "Edge.Cuts")
		(uuid "{three}")
	)
""",
    )
    # KiCad 7 says "solid" for a filled shape, and KiCad 5 nothing at all.
    text = export(V7, *made).decode()
    behind = "    (effects (font (size 1 1) (thickness 0.15) bold) (justify left))\n  )\n"
    assert text == V7.decode().replace(behind, behind + (
        f'  (gr_line (start 1 1) (end 2 1) (stroke (width 0.1) (type solid)) (layer "F.Cu") (tstamp {one}))\n'
        f'  (gr_poly (pts\n\t{corners}\n)'
        f' (stroke (width 0) (type solid)) (fill solid) (layer "F.SilkS") (tstamp {two}))\n'
        f'  (gr_arc (start 1 1) (mid 2 2) (end 3 1)'
        f' (stroke (width 0.2) (type solid)) (layer "Edge.Cuts") (tstamp {three}))\n'
    ))  # fmt: skip
    last = "  (gr_curve (pts (xy 5 15) (xy 6 16) (xy 7 16) (xy 8 15)) (layer F.SilkS) (width 0.12))\n"
    assert export(LEGACY, *made).decode() == LEGACY.decode().replace(last, last + (
        "  (gr_line (start 1 1) (end 2 1) (layer F.Cu) (width 0.1) (tstamp 00000000))\n"
        f"  (gr_poly (pts\n\t{corners}\n) (layer F.SilkS) (width 0) (tstamp 00000000))\n"
        "  (gr_arc (start 2 1) (end 1 1) (angle -180) (layer Edge.Cuts) (width 0.2) (tstamp 00000000))\n"
    ))  # fmt: skip


def test_a_drawing_with_a_net():
    data = Board(nets=["GND"]).text().replace("(version 20240108)", "(version 20241229)").encode()
    data = data.replace(b"(fill no)", b"(fill no)")
    out = export(
        data, ch("add_graphic", A, shape="rect", points=[(1.0, 1.0), (5.0, 4.0)], width=0.2, layer="F.Cu", net="GND")
    )
    assert '\t\t(layer "F.Cu")\n\t\t(net 1)\n' in out.decode()
    g = parse(out).graphics[0]
    assert g.net == "GND"
    assert b"(net 1)" not in export(out, ch("edit_graphic", g.id, net="")).replace(b'(net 1 "GND")', b"")


def test_a_line_leaves_the_outline_and_comes_back():
    """The outline is a list of its own in the model. A line that changes sides goes behind all others in the file."""
    d = parse(V7)
    ids = [g.id for g in own_edges(d)]
    out = export(V7, ch("edit_graphic", ids[0], layer="F.SilkS"))
    moved = parse(out)
    assert [g.id for g in own_edges(moved)] == ids[1:] and not moved.outline.closed
    assert [g.id for g in moved.graphics] == [d.graphics[0].id, ids[0]]
    # Everything else about it stays, also what VIA doesn't model.
    assert f'(stroke (width 0.05) (type dash)) (layer "F.SilkS") (tstamp {ids[0]}))' in out.decode()
    back = parse(export(out, ch("edit_graphic", ids[0], layer="Edge.Cuts")))
    assert back.outline.closed and [g.id for g in own_edges(back)] == [*ids[1:], ids[0]]


def test_removing_a_drawing_takes_it_out_of_its_group():
    ident = "00000000-0000-4000-8000-000000009001"
    group, members = EVERYTHING.split(b'(group "Pair"')
    data = group + b'(group "Pair"' + members.replace(b'(members "', f'(members "{ident}" "'.encode())
    out = export(data, ch("remove_graphic", own_edges(parse(data))[0].id))
    assert ident not in out.decode()
    assert out == without(EVERYTHING, "\t(gr_rect", "\t)")


# ------------------------------------------------------------------------------- texts


def test_changing_a_text_in_kicad7_format():
    t = parse(V7).texts[0]
    out = export(
        V7,
        ch("edit_text", t.id, text='Rev "B"\nsecond line', x=12.5, rotation=90.0, height=1.5, thickness=0.2, bold=False,
           italic=True, align="center", mirrored=True, valign="bottom"),
    )  # fmt: skip
    assert out == swapped(
        V7,
        ('"Rev A" (at 10 4)', '"Rev \\"B\\"\\nsecond line" (at 12.5 4 90)'),
        ("(font (size 1 1) (thickness 0.15) bold) (justify left)",
         "(font (size 1.5 1) (thickness 0.2) italic) (justify bottom mirror)"),
    )  # fmt: skip
    again = parse(out).texts[0]
    assert (again.text, again.width, again.height) == ('Rev "B"\nsecond line', 1.0, 1.5)
    # Upright and in the middle again, KiCad 7 writes neither the angle nor how it is aligned.
    plain = export(out, ch("edit_text", t.id, rotation=0.0, mirrored=False, valign="center", italic=False)).decode()
    assert "(at 12.5 4) (layer" in plain and "(effects (font (size 1.5 1) (thickness 0.2)))" in plain


def test_new_texts_in_every_format():
    state = {"text": "Rev A", "x": 5.0, "y": 6.5, "layer": "F.SilkS", "width": 1.2, "height": 1.0, "thickness": 0.15}
    text = ch("add_text", A, **state, bold=True, align="right")
    after = parse(export(REFERENCE, text))
    out = export(REFERENCE, text).decode()
    assert f"""	(gr_text "Rev A"
		(at 5 6.5 0)
		(layer "F.SilkS")
		(uuid "{A}")
		(effects (font (size 1 1.2) (thickness 0.15) (bold yes)) (justify right))
	)
""" in out  # fmt: skip
    assert (after.texts[-1].id, after.texts[-1].bold, after.texts[-1].width) == (A, True, 1.2)
    style = "(effects (font (size 1 1.2) (thickness 0.15) bold) (justify right))"
    assert f'  (gr_text "Rev A" (at 5 6.5) (layer "F.SilkS") (tstamp {A}) {style})\n' in export(V7, text).decode()
    out = export(LEGACY, text).decode()
    assert f'  (gr_text "Rev A" (at 5 6.5) (layer F.SilkS) (tstamp 6F1D3C52) {style})\n' in out


def test_a_changed_text_loses_its_cached_glyphs():
    """KiCad stores the outlines of a TrueType text where the text was. It draws them again when they are missing."""
    cache = '(render_cache "Rev A" 0 (polygon (pts (xy 1 1) (xy 2 1) (xy 2 2))))'
    data = swapped(V7, ("(justify left))\n  )", f"(justify left))\n    {cache}\n  )"),
                   ("(font (size 1 1)", '(font (face "Arial") (size 1 1)'))  # fmt: skip
    t = parse(data).texts[0]
    assert t.font == "Arial"
    assert cache in export(data, ch("edit_text", t.id, locked=True)).decode()
    out = export(data, ch("edit_text", t.id, x=11.0)).decode()
    assert cache not in out and '(font (face "Arial") (size 1 1)' in out


# ------------------------------------------------------------------------------- layers


def test_a_layer_gets_a_name_and_a_type():
    back = ch("edit_layer", "B.Cu", user_name="Ground", type="power")
    assert export(V7, back, ch("edit_layer", "F.SilkS", user_name="")) == swapped(
        V7,
        ('(31 "B.Cu" signal)', '(31 "B.Cu" power "Ground")'),
        ('(37 "F.SilkS" user "F.Silkscreen")', '(37 "F.SilkS" user)'),
    )


def test_two_more_copper_layers_split_the_last_dielectric():
    """Four layers with dielectrics of 0.2, 0.9 (two sheets) and 0.2 mm. The last one becomes three with two copper
    layers of 0.035 mm between them: (0.2 - 2 x 0.035) / 3 = 0.043333 mm each."""
    out = export(
        FEATURES,
        ch("set_copper_layer_count", count=6),
        ch("edit_layer", "In3.Cu", user_name="Power", type="power"),
        ch("add_track", A, start={"x": 1.0, "y": 1.0}, end={"x": 2.0, "y": 1.0}, width=0.2, layer="In4.Cu"),
    )
    d = parse(out)
    copper = [(la.index, la.name, la.user_name, la.source_type) for la in d.layers if la.kind == "copper"]
    assert copper[3:5] == [(8, "In3.Cu", "Power", "power"), (10, "In4.Cu", None, "signal")]
    assert [name for _, name, _, _ in copper] == ["F.Cu", "In1.Cu", "In2.Cu", "In3.Cu", "In4.Cu", "B.Cu"]
    assert d.stackup is not None
    behind = [(la.name, la.type, la.thickness) for la in d.stackup.layers]
    at = [n for n, _, _ in behind].index("dielectric 3")
    assert behind[at : at + 6] == [
        ("dielectric 3", "prepreg", 0.043333), ("In3.Cu", "copper", 0.035), ("dielectric 4", "core", 0.043333),
        ("In4.Cu", "copper", 0.035), ("dielectric 5", "prepreg", 0.043333), ("B.Cu", "copper", 0.035),
    ]  # fmt: skip
    # Back to four: the sheets join again, 3 x 0.043333 + 2 x 0.035 = 0.199999 mm.
    back = parse(export(out, ch("remove_track", A), ch("set_copper_layer_count", count=4)))
    assert back.stackup is not None
    sheets = [(la.name, la.thickness) for la in back.stackup.layers if la.name.startswith("dielectric")]
    assert sheets[-1] == ("dielectric 3", 0.199999)
    assert [la.name for la in back.layers] == [la.name for la in parse(FEATURES).layers]


def test_layers_go_only_when_nothing_is_on_them():
    four = Board(copper=("F.Cu", "In1.Cu", "In2.Cu", "B.Cu")).footprint(
        "J1", 5, 5, [{"type": "thru_hole", "drill": 0.8, "net": "A"}]
    )
    data = four.bytes()
    fewer = ch("set_copper_layer_count", count=2)
    d = parse(export(data, fewer))
    assert [la.name for la in d.layers if la.kind == "copper"] == ["F.Cu", "B.Cu"]
    assert d.components[0].pads[0].layers == ["F.Cu", "B.Cu"]  # *.Cu in the file
    used = four.track((5, 5), (9, 5), 0.25, "A", layer="In2.Cu").bytes()
    track = parse(used).tracks[0].id
    with pytest.raises(ValueError, match=r"In1\.Cu and In2\.Cu can't go while something is on it: 1 track"):
        export(used, fewer)
    # ... unless it goes, or moves to another layer, at the same time.
    assert len(parse(export(used, fewer, ch("remove_track", track))).tracks) == 0
    assert parse(export(used, fewer, ch("edit_track", track, layer="B.Cu"))).tracks[0].layer == "B.Cu"
    # What VIA doesn't show is found in the file itself.
    curve = '(gr_curve (pts (xy 1 1) (xy 2 2) (xy 3 2) (xy 4 1)) (stroke (width 0.2) (type solid)) (layer "In1.Cu"))\n)'
    hidden = data.decode().rstrip().removesuffix(")") + curve
    with pytest.raises(ExportVerificationError, match=r"something VIA doesn't show is still on In1\.Cu"):
        export(hidden.encode(), fewer)


def test_a_dielectric_of_several_sheets_is_left_to_kicad():
    sheet = '(layer "dielectric 3"\n\t\t\t\t(type "prepreg")\n\t\t\t\t(thickness 0.2)'
    data = swapped(FEATURES, (sheet, sheet.replace("0.2", "0.1") + " addsublayer (thickness 0.1)"))
    d = parse(data)
    changes = resolve(d, [ch("set_copper_layer_count", count=6), ch("edit_layer", "In3.Cu", user_name="X")])
    result = export_changes(data, None, changes)
    assert result.data == data and result.applied == []
    assert "made of several sheets" in result.refused[0][1] and "no layer called In3.Cu" in result.refused[1][1]


# ------------------------------------------------------ the model agrees with the file


def test_applied_changes_and_the_saved_file_have_the_same_statistics():
    d = parse(REFERENCE)
    changes = [
        ch("add_zone", A, outline=BOX, layers=["F.Cu"], net="GND"),
        ch("remove_zone", d.zones[0].id),
        ch("edit_graphic", own_edges(d)[0].id, points=[(100.0, 95.0), (150.0, 95.0)]),
        ch("set_copper_layer_count", count=4),
    ]
    after, saved = apply(d, resolve(d, changes)), parse(export(REFERENCE, *changes))
    assert after.stats == saved.stats and after.net_stats == saved.net_stats
    assert (saved.stats.zone_count, saved.stats.copper_layer_count) == (1, 4)
    assert not saved.outline.closed  # the top edge moved away from its neighbours


# --------------------------------------------------------------------------- real boards


@pytest.mark.parametrize("name", REAL)
def test_every_kind_of_object_edit_on_real_boards(name):
    """Every zone, drawing and text of the board is changed or removed, new ones are added, and the board gets two
    more copper layers. ``export_changes`` parses the result again and fails if anything differs from the changes."""
    path = HERE / "real" / name
    if not path.exists():
        pytest.skip(f"{name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    data = path.read_bytes()
    d = parse(data)
    v5 = (d.source.format_version or "") < "2020"
    nets = [n.name for n in d.nets if n.name]
    count = d.stats.copper_layer_count
    changes = [ch("set_copper_layer_count", count=count + 2), ch("edit_layer", f"In{count - 1}.Cu", type="power")]
    for i, z in enumerate(d.zones):
        ring = [(p.x + 0.5, p.y) for p in z.outline]
        state: dict = [
            {"outline": ring}, {"net": nets[i % len(nets)]}, {"clearance": 0.33, "priority": 5},
            {"min_thickness": 0.26}, {"smoothing": "fillet", "smoothing_radius": 0.4}, {},
        ][i % 6]  # fmt: skip
        changes.append(ch("edit_zone", z.id, **state) if state else ch("remove_zone", z.id))
        new = {"outline": ring, "layers": [f"In{count - 1}.Cu"], "net": nets[-1], "pad_connection": "none"}
        changes.append(ch("add_zone", str(uuid.uuid5(uuid.NAMESPACE_OID, f"z{i}")), **new))
    drawings = [*d.graphics, *own_edges(d)]
    for i, g in enumerate(drawings):
        points = [(p.x, p.y + 0.25) for p in g.points]
        state = [{"points": points}, {"width": 0.23}, {"layer": "Edge.Cuts" if g.layer != "Edge.Cuts" else "Dwgs.User"},
                 {}][i % 4]  # fmt: skip
        changes.append(ch("edit_graphic", g.id, **state) if state else ch("remove_graphic", g.id))
        shape = g.kind if not (v5 and g.kind == "rect") else "line"
        new = {"shape": shape, "points": points, "width": 0.1, "layer": "Dwgs.User"}
        changes.append(ch("add_graphic", str(uuid.uuid5(uuid.NAMESPACE_OID, f"g{i}")), **new))
    for i, t in enumerate(d.texts):
        state = [{"text": "é\n" + t.text, "x": 1.0}, {"rotation": 45.0, "bold": not t.bold}, {"width": 2.0}, {}][i % 4]
        changes.append(ch("edit_text", t.id, **state) if state else ch("remove_text", t.id))
    out = parse(export(data, *changes))
    assert out.stats.copper_layer_count == count + 2
    assert len(out.zones) == 2 * len(d.zones) - len(d.zones) // 6
    assert len(out.graphics) + len(own_edges(out)) == 2 * len(drawings) - len(drawings) // 4
    assert len(out.texts) == len(d.texts) - len(d.texts) // 4
