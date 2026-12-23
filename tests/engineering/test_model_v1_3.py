"""What schema 1.3 adds: texts, the settings of zones, and drawings that can be told apart.

The boards are written here the way each KiCad version writes them; expected values are read off by hand.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign, Zone

LEGACY = (Path(__file__).parent / "fixtures/via_legacy_v5.kicad_pcb").read_bytes()


def parse(*items: str, version: int = 20241229) -> PCBDesign:
    names = ["F.Cu", "In1.Cu", "B.Cu"]
    layers = " ".join(f'({i} "{n}" signal)' for i, n in enumerate(names)) + ' (25 "Edge.Cuts" user) (5 "F.SilkS" user)'
    text = f'(kicad_pcb (version {version}) (layers {layers}) (net 0 "") (net 1 "GND") {" ".join(items)})'
    return KiCadAdapter().parse(text.encode(), filename="b.kicad_pcb")


def zone(rest: str, version: int = 20241229) -> Zone:
    corners = "(polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10)))"
    return parse(f'(zone (net 1) (net_name "GND") (layer "F.Cu") {rest} {corners})', version=version).zones[0]


def test_texts():
    d = parse(
        r"""(gr_text "Rev \"B\"\n${REVISION}" (at 12.5 4 90) (layer "F.Cu" knockout) (uuid "t1") (locked yes)
        (effects (font (face "Arial") (size 1.5 1.2) (thickness 0.2) (bold yes) (italic yes))
        (justify left bottom mirror)))""",
        '(gr_text "plain" (at 1 2) (layer "F.SilkS") (effects (font (size 1 1))))',
    )
    a, b = d.texts
    assert (a.text, a.layer, a.position.x, a.position.y, a.rotation) == ('Rev "B"\n${REVISION}', "F.Cu", 12.5, 4, 90)
    assert (a.height, a.width, a.thickness, a.font) == (1.5, 1.2, 0.2, "Arial")  # KiCad writes the height first
    assert (a.bold, a.italic, a.align, a.valign, a.mirrored) == (True, True, "left", "bottom", True)
    assert (a.locked, a.id) == (True, "t1")
    assert (b.rotation, b.bold, b.align, b.valign, b.mirrored) == (0, False, "center", "center", False)
    assert b.thickness is None and b.font is None and b.uuid is None and (b.id or "").startswith("txt:")


def test_bare_words_of_kicad7():
    """KiCad 7 writes the lock behind the name of the node, and the style as words. The text itself is in quotes."""
    style = "(effects (font (size 1 1) (thickness 0.2) bold italic))"
    (t,) = parse(f'(gr_text locked "locked" (at 1 2) (layer "F.SilkS") {style})', version=20221018).texts
    assert (t.text, t.bold, t.italic, t.locked) == ("locked", True, True, True)


def test_zone_settings():
    z = zone(
        '(uuid "z1") (locked yes) (priority 3) (connect_pads yes (clearance 0.3)) (min_thickness 0.2) '
        "(fill yes (mode hatch) (thermal_gap 0.4) (thermal_bridge_width 0.6) (smoothing fillet) (radius 1.5) "
        "(island_removal_mode 2) (island_area_min 7))"
    )
    assert (z.locked, z.priority, z.clearance, z.min_thickness) == (True, 3, 0.3, 0.2)
    assert (z.pad_connection, z.thermal_gap, z.thermal_bridge) == ("solid", 0.4, 0.6)
    assert (z.islands, z.island_area, z.hatched) == ("below_area", 7, True)
    assert (z.smoothing, z.smoothing_radius) == ("fillet", 1.5)
    # What KiCad leaves out is its default: thermal reliefs, islands removed, sharp corners.
    z = zone("(connect_pads (clearance 0)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))")
    assert (z.pad_connection, z.islands, z.smoothing) == ("thermal", "always", "none")
    assert not z.hatched and not z.locked
    assert zone("(connect_pads no (clearance 0))").pad_connection == "none"
    assert zone("(connect_pads thru_hole_only (clearance 0))").pad_connection == "thru_hole_only"
    # A keep-out area has no copper to describe.
    z = zone("(connect_pads (clearance 0)) (keepout (tracks not_allowed) (vias allowed) (copperpour allowed)) (fill)")
    assert z.keepout and z.pad_connection is None and z.islands is None and z.smoothing is None


def test_cut_outs_and_rounded_outlines():
    hole = "(polygon (pts (xy 2 2) (xy 4 2) (xy 4 4)))"
    d = parse(
        f'(zone (net 1) (layer "F.Cu") (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))) {hole} {hole})',
        '(zone (net 1) (layer "F.Cu") (polygon (pts (arc (start 0 0) (mid 5 -5) (end 10 0)) (xy 10 10) (xy 0 10))))',
    )
    assert [[(p.x, p.y) for p in h] for h in d.zones[0].holes] == [[(2, 2), (4, 2), (4, 4)]] * 2
    assert (d.zones[0].area, d.zones[0].arcs) == (100, False)
    assert d.zones[1].arcs and d.zones[1].holes == []


def test_drawings_have_an_identity():
    line = '(gr_line (start 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (layer "F.SilkS"){})'
    d = parse(
        line.format(' (uuid "a")'), line.format(""), line.format(""),
        '(gr_line (start 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (locked yes) (layer "Edge.Cuts") (uuid "e"))',
    )  # fmt: skip
    a, b, c = (g.id or "" for g in d.graphics)
    assert a == "a" and b.startswith("gfx:") and c == f"{b}~2"  # two drawn over each other
    (edge,) = d.outline.graphics
    assert (edge.id, edge.locked, d.graphics[0].locked) == ("e", True, False)
    # A drawing with an open solder mask names two layers; it is on the copper one.
    both = '(gr_line (start 0 0) (end 1 0) (stroke (width 0.1) (type solid)) (layers "F.Cu" "F.Mask") (net 1))'
    assert [(g.layer, g.net) for g in parse(both).graphics] == [("F.Cu", "GND")]


@pytest.mark.parametrize(
    ("version", "node", "layer", "filled"),
    [
        (20241229, "(gr_rect (start 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill yes)", "F.SilkS", True),
        (20241229, "(gr_rect (start 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill no)", "F.SilkS", False),
        (20221018, "(gr_circle (center 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill solid)", "F.SilkS", True),
        (20221018, "(gr_circle (center 0 0) (end 1 1) (stroke (width 0.1) (type solid)) (fill none)", "F.SilkS", False),
        # KiCad 5 doesn't say: a polygon is filled unless it is the outline, anything else isn't.
        (20171130, "(gr_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (width 0.1)", "F.SilkS", True),
        (20171130, "(gr_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (width 0.1)", "Edge.Cuts", False),
        (20171130, "(gr_circle (center 0 0) (end 1 1) (width 0.1)", "F.SilkS", False),
    ],
)
def test_whether_a_drawing_is_filled(version, node, layer, filled):
    d = parse(f"{node} (layer {layer}))", version=version)
    (g,) = d.graphics or d.outline.graphics
    assert g.filled is filled


def test_what_is_not_read_is_named():
    curve = '(gr_curve (pts (xy 1 1) (xy 2 2) (xy 3 2) (xy 4 1)) (stroke (width 0.2) (type solid)) (layer "F.SilkS"))'
    d = parse("(dimension)", "(gr_text_box)", "(gr_text_box)", "(image)", "(group)", "(starfield)", curve)
    assert [(w.code, w.message) for w in d.warnings if w.code != "missing_outline"] == [
        ("unsupported_curve", "Bezier curve on layer F.SilkS is not supported and was skipped"),
        ("unsupported_object", "Ignored unsupported top-level object 'starfield'"),
        ("not_shown", "1 dimension, 2 text boxes and 1 image stay in the file but aren't shown"),
    ]
    assert parse("(image)").warnings[0].message == "1 image stays in the file but isn't shown"


def test_designs_of_schema_1_2_still_load():
    data = json.loads(KiCadAdapter().parse(LEGACY, filename="b.kicad_pcb").model_dump_json())
    data["schema_version"] = "1.2.0"
    data.pop("texts")
    for g in data["graphics"] + data["outline"]["graphics"]:
        for name in ("id", "uuid", "locked", "arcs"):
            g.pop(name)
    old = PCBDesign.model_validate(data)
    assert old.texts == [] and all(g.id is None and not g.locked for g in old.outline.graphics)
