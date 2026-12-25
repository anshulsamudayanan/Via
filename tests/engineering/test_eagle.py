"""The EAGLE adapter, on a board written by hand for it and on small variations of one.

Expected values are worked out from ``via_reference_v9.brd`` with EAGLE's rules: Y points up, a part is turned
counter-clockwise, then mirrored left to right, then moved. The comments show the steps.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

import pytest

from tests.engineering.kicad_reading import compare, drawings, texts
from via_pcb import PCBDesign, UnsupportedFormatError, parse_pcb
from via_pcb.adapters import AdapterNotFoundError, EagleAdapter
from via_pcb.analysis import default_engine
from via_pcb.analysis.shapes import copper_centre, pad_core
from via_pcb.models import Component, Pad, Point, Track

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures/via_reference_v9.brd"
#: The same board as KiCad 10 imports it (``scripts/kicad_import.py``).
BY_KICAD = HERE / "fixtures/kicad10/via_reference_v9.kicad_pcb"
REAL = HERE / "real/adafruit_aht20.brd"


@pytest.fixture(scope="module")
def board() -> PCBDesign:
    return parse_pcb(FIXTURE)


def part(d: PCBDesign, reference: str) -> Component:
    return next(c for c in d.components if c.reference == reference)


def pad(d: PCBDesign, reference: str, number: str) -> Pad:
    return next(p for p in part(d, reference).pads if p.number == number)


def xy(p: Point) -> tuple[float, float]:
    return (p.x, p.y)


def test_source_and_counts(board):
    s = board.source
    assert (s.format, s.format_version, s.y_axis, s.filename) == ("eagle", "9.6.2", "up", "via_reference_v9.brd")
    assert [(n.code, n.name) for n in board.nets] == [(1, "VCC"), (2, "SIG"), (3, "GND")]
    # 7 elements and the hole. Pads: 2 CHIP x 2, 3 CORNER x 3, 2 PINS x 6 pads and a hole, 1 hole.
    assert (board.stats.component_count, board.stats.pad_count) == (8, 4 + 9 + 14 + 1)
    assert (board.stats.track_count, board.stats.via_count, board.stats.copper_layer_count) == (5, 2, 2)


def test_outline(board):
    assert board.outline.closed and board.bbox is not None
    assert (board.bbox.min_x, board.bbox.min_y, board.bbox.max_x, board.bbox.max_y) == (0, -30, 40, 0)
    # 40 x 30, less a corner of 5 mm rounded off (5² - 5²π/4) and a round opening of radius 2.
    assert board.outline.area == pytest.approx(1200 - 25 * (1 - math.pi / 4) - 4 * math.pi, abs=0.1)
    arc = next(g for g in board.outline.graphics if g.kind == "arc")
    # From (40, 25) to (35, 30), a quarter turn counter-clockwise around (35, 25).
    r = 5 * math.sqrt(0.5)
    assert xy(arc.points[1]) == pytest.approx((35 + r, -(25 + r)))


def test_layers(board):
    layers = {la.name: la for la in board.layers}
    assert [la.name for la in board.layers[:2]] == ["F.Cu", "B.Cu"]
    assert (layers["B.Cu"].index, layers["B.Cu"].user_name, layers["B.Cu"].side) == (16, "Bottom", "bottom")
    assert (layers["F.SilkS"].user_name, layers["F.SilkS"].kind) == ("tPlace, tNames", "silkscreen")
    assert (layers["Milling"].index, layers["Notes"].index) == (46, 101)  # used, and EAGLE's alone
    assert not {"Route2", "Measures", "tRestrict"} & layers.keys()


def test_part_that_is_turned(board):
    r1 = part(board, "R1")
    assert (xy(r1.position), r1.rotation, r1.side, r1.layer) == ((10, -10), 90, "top", "F.Cu")
    assert (r1.value, r1.footprint, r1.properties) == ("10k", "via-parts:CHIP", {"MPN": "RC0603"})
    assert (r1.attributes, r1.locked) == (["smd"], False)
    # Pad 1 is 1 mm left of the middle; a quarter turn puts it 1 mm below.
    one = pad(board, "R1", "1")
    assert (xy(one.position), one.rotation, one.net) == ((10, -9), 90, "VCC")
    assert (one.type, one.shape, xy(one.size), one.layers) == ("smd", "rect", (0.8, 1), ["F.Cu", "F.Paste", "F.Mask"])
    # A tenth of the smaller side, within 0.05 and 0.1 mm; a twentieth, at most 0.04 mm.
    assert (one.solder_mask_margin, one.solder_paste_margin) == (0.08, -0.04)


def test_part_at_an_odd_angle(board):
    # Pad 1 at (2, 1) turned by 30°: (2 cos - sin, 2 sin + cos) from (30, 9).
    c, s = math.cos(math.pi / 6), 0.5
    one = pad(board, "U3", "1")
    assert xy(one.position) == pytest.approx((30 + 2 * c - s, -(9 + 2 * s + c)), abs=1e-6)
    assert (one.rotation, pad(board, "U3", "2").rotation) == (30, 60)


def test_part_on_the_bottom(board):
    r2, u2 = part(board, "R2"), part(board, "U2")
    assert (r2.side, r2.layer, r2.rotation, r2.locked) == ("bottom", "B.Cu", 180, True)
    assert xy(pad(board, "R2", "1").position) == (16, -10)  # left of the middle, seen from below
    assert "dnp" in r2.attributes and "dnp" not in u2.attributes  # left out in the variant that is current

    # MR90: (2, 1) -> turned (-1, 2) -> mirrored (1, 2) -> (31, 20). The turned pad: 180 - (90 + 30).
    one, two, three = u2.pads
    assert (u2.rotation, xy(one.position), one.rotation) == (90, (31, -20), 90)
    assert (xy(two.position), two.rotation) == ((31, -16), 60)
    assert (xy(three.position), three.layers, three.zone_connection) == ((29, -18), ["B.Cu"], "solid")
    assert one.layers == ["B.Cu", "B.Paste", "B.Mask"]
    assert (two.shape, two.roundrect_ratio, three.roundrect_ratio) == ("roundrect", 0.25, 0.5)
    # Its line on the silkscreen from (-3, -2) to (3, -2): (2, -3), (2, 3) turned, (-2, -3), (-2, 3) mirrored.
    line = u2.graphics[0]
    assert (line.layer, [xy(p) for p in line.points]) == ("B.SilkS", [(28, -15), (28, -21)])
    assert {g.layer for g in u2.graphics} == {"B.SilkS", "B.CrtYd"}


def test_pads_with_holes(board):
    a, b, c, d, e, f, hole = part(board, "J1").pads
    copper, mask = ["F.Cu", "B.Cu"], ["F.Mask", "B.Mask"]
    # The ring is a quarter of the drill, between 0.3 and 0.5 mm: 0.8 + 2 x 0.3.
    assert (a.shape, xy(a.size), a.drill.diameter, a.layers) == ("rect", (1.4, 1.4), 0.8, copper + mask)
    assert (b.shape, b.size.x, c.shape, c.size.x) == ("circle", 1.6, "octagon", 1.6)  # as drawn, which is more
    assert (d.shape, xy(d.size), d.rotation, d.drill.offset) == ("oval", (3, 1.5), 90, None)  # 100 % longer
    # 60 % longer, all of it on one side: the copper's middle is 0.45 mm from the hole.
    assert (e.shape, xy(e.size), xy(e.drill.offset)) == ("oval", (2.4, 1.5), (0.45, 0))
    assert copper_centre(e) == pytest.approx((6.45, -3))
    assert (f.size.x, f.layers, f.solder_mask_margin, f.zone_connection) == (3, copper, None, "solid")
    assert (hole.type, xy(hole.position), hole.drill.diameter, hole.net) == ("npth", (13.5, -3), 1.1, None)
    assert part(board, "J1").attributes == ["through_hole"]
    assert [p.solder_mask_margin for p in (a, d)] == [0.1, 0.1]

    # On the bottom the long side points the other way: 0.45 mm left of the hole at (24, 21).
    e = pad(board, "J2", "E")
    assert (xy(e.position), copper_centre(e)) == ((24, -21), pytest.approx((23.55, -21)))


def test_octagon_is_measured_exactly(board):
    core, radius, approx = pad_core(pad(board, "J1", "C"))  # 1.6 mm wide, at (11, 6)
    assert (len(core), radius, approx) == (8, 0, False)
    side = 1.6 * math.tan(math.pi / 8)
    assert all(math.dist(p, q) == pytest.approx(side) for p, q in zip(core, [*core[1:], core[0]], strict=True))
    assert max(x for x, _ in core) == pytest.approx(11.8)
    assert max(y for _, y in core) == pytest.approx(-6 + 0.8)


def test_tracks_and_vias(board):
    arc, straight = board.tracks[:2]
    # A quarter turn clockwise from (10, 9) to (7, 6), around (7, 9).
    r = 3 * math.sqrt(0.5)
    assert (arc.kind, xy(arc.start), xy(arc.end), arc.net) == ("arc", (10, -9), (7, -6), "VCC")
    assert xy(arc.mid) == pytest.approx((7 + r, -(9 - r)), abs=1e-6)
    assert arc.length == pytest.approx(3 * math.pi / 2, abs=1e-5)
    assert (straight.kind, straight.width, straight.layer, straight.length) == ("segment", 0.5, "F.Cu", 1)
    first, second = board.vias
    assert (xy(first.position), first.drill, first.diameter, first.net) == (
        (12, -13),
        0.4,
        0.7,
        "SIG",
    )  # 0.4 + 2 x 0.15
    assert (second.diameter, second.via_type, second.layers) == (2.4, "through", ["F.Cu", "B.Cu"])  # as drawn


def test_polygons(board):
    bottom, top, cutout = board.zones[:3]
    assert (bottom.net, bottom.layers, bottom.area) == ("GND", ["B.Cu"], 38 * 11)
    assert (bottom.filled, bottom.fills) == (True, None)  # to be poured; the file doesn't say what came of it
    assert (bottom.priority, bottom.clearance, bottom.min_thickness) == (5, 0.4, 0.3)
    assert (bottom.pad_connection, bottom.thermal_gap, bottom.islands) == ("thermal", 0.254, "always")
    # 6 x 4 mm and half a circle of radius 2 on its right side.
    assert (top.arcs, top.hatched, top.pad_connection, top.islands) == (True, True, "solid", "never")
    assert top.area == pytest.approx(24 + 2 * math.pi, abs=0.05) and max(p.x for p in top.outline) == pytest.approx(30)
    assert (top.priority, top.clearance) == (6, None)
    assert (cutout.keepout, cutout.keepout_rules.copper_pour, cutout.keepout_rules.tracks) == (True, False, None)


def test_restricted_areas(board):
    areas = {z.name: z for z in board.zones if z.keepout}
    assert areas.keys() == {"cutout", "U1 tRestrict", "U2 bRestrict", "U3 tRestrict", "tRestrict", "vRestrict"}
    # On the bottom, a part's area for the top is one for the bottom.
    assert (areas["U1 tRestrict"].layers, areas["U2 bRestrict"].layers) == (["F.Cu"], ["B.Cu"])
    assert [xy(p) for p in areas["U1 tRestrict"].outline] == [(11, -16.5), (12, -16.5), (12, -17.5)]
    rules = areas["tRestrict"].keepout_rules
    assert (rules.tracks, rules.vias, rules.pads, rules.copper_pour) == (False, False, False, False)
    vias = areas["vRestrict"]
    assert (vias.layers, vias.keepout_rules.vias, vias.keepout_rules.tracks) == (["F.Cu", "B.Cu"], False, None)
    assert vias.area == pytest.approx(math.pi * 1.5**2, rel=0.01)


def test_drawings(board):
    by_layer = {}
    for g in board.graphics:
        by_layer.setdefault(g.layer, []).append(g)
    line, disc, ring, box, turned = by_layer["F.SilkS"]
    assert (line.kind, line.width, xy(line.points[0])) == ("line", 0.2, (2, -28))
    assert (disc.filled, ring.filled, ring.width) == (True, False, 0.3)
    assert (box.kind, box.filled, [xy(p) for p in box.points]) == ("rect", True, [(33, -1), (35, -2)])
    # 2 x 1 mm around (34, 3.5), turned by 45°: its right end is (1 cos + 0.5 sin) from the middle.
    assert (turned.kind, len(turned.points)) == ("polygon", 4)
    assert max(p.x for p in turned.points) == pytest.approx(34 + 1.5 * math.sqrt(0.5), abs=1e-6)
    # Half a turn clockwise from (4, 2) to (8, 2) goes over the top.
    (bow,) = by_layer["B.SilkS"]
    assert xy(bow.points[1]) == pytest.approx((6, -4))
    (shape,) = by_layer["Notes"]
    assert (shape.arcs, shape.width, shape.filled) == (True, 0.2, True)


def test_texts(board):
    rev, back, down, spun = board.texts
    # The pen, 12 % of the size, is part of it.
    assert (rev.text, rev.layer, xy(rev.position), rev.rotation) == ("REV A", "F.SilkS", (5, -25), 0)
    assert (rev.height, rev.thickness, rev.align, rev.valign, rev.font) == (1.32, 0.18, "left", "bottom", None)
    assert (back.mirrored, back.align, back.valign, back.height, back.font) == (
        True,
        "center",
        "center",
        2,
        "proportional",
    )
    # Upside down it is turned back, and grows the other way from the same point; not when it may "spin".
    assert (down.rotation, down.align, down.valign) == (0, "right", "top")
    assert (spun.rotation, spun.align, spun.valign) == (180, "left", "bottom")


def test_hole_of_the_board(board):
    hole = part(board, "HOLE1")
    assert (xy(hole.position), hole.pads[0].drill.diameter, hole.pads[0].type) == ((2.5, -27), 3.2, "npth")
    assert "exclude_from_bom" in hole.attributes


def test_rules_and_classes(board):
    c = board.constraints
    r = c.rules
    assert (c.rules_source, r.min_clearance, r.min_track_width) == ("board_file", 0.1524, 0.1524)  # 6 mil
    assert (r.min_through_hole_diameter, r.min_hole_to_hole, r.min_copper_edge_clearance) == (0.3, 0.254, 0.5)
    default, power = c.net_classes
    assert (default.name, default.clearance, default.track_width, default.nets) == (
        "default",
        0.15,
        None,
        ["SIG", "GND"],
    )
    assert (power.clearance, power.track_width, power.via_drill, power.nets) == (0.25, 0.5, 0.4, ["VCC"])
    assert c.board_thickness == 1.605  # 0.035 + 1.5 + 0.07
    assert [la.thickness for la in board.stackup.layers] == [0.035, 1.5, 0.07]


def test_what_is_not_read_is_said(board):
    assert {w.code: w.message for w in board.warnings} == {
        "board_holes": "1 hole that isn't in a part is listed as HOLE1",
        "not_shown": "1 dimension stays in the file but isn't shown",
        "clearance_matrix": "The board's rules have different clearances between tracks, pads and vias "
        "(0.1524 to 0.25 mm); VIA records the smallest",
        "class_clearances": "Net class power has its own clearances to other classes than the default one; VIA doesn't"
        " record those",
    }


def test_ids_are_stable_and_unique(board):
    def ids(d: PCBDesign) -> list[str | None]:
        parts = [i for c in d.components for i in (c.id, *(p.id for p in c.pads))]
        return parts + [o.id for o in (*d.tracks, *d.vias, *d.zones, *d.graphics, *d.texts, *d.outline.graphics)]

    assert ids(board) == ids(parse_pcb(FIXTURE)) and None not in ids(board)
    assert len(set(ids(board))) == len(ids(board))


# ------------------------------------------------------------------- KiCad's reading


def test_kicad_reads_the_same(board):
    theirs = parse_pcb(BY_KICAD)
    # An octagon is a square without its corners in KiCad. It takes the length of "long" pads for "offset" ones too, and
    # the drawn diameter of a pad even where the rules ask for a wider ring.
    expected = {
        f"{part} pad {rest}"
        for part, x in (("J1", 6), ("J2", 24))
        for rest in (
            "C: shape is octagon, KiCad has roundrect",
            "C: corner is None, KiCad has 0.25",
            "E: size is x=2.4 y=1.5, KiCad has x=3.0 y=1.5",
            f"E: copper is {(x + 0.45, -3.0) if part == 'J1' else (x - 0.45, -21.0)}, "
            f"KiCad has {(x + 0.75, -3.0) if part == 'J1' else (x - 0.75, -21.0)}",
            "F: size is x=3.0 y=3.0, KiCad has x=2.6 y=2.6",
        )
    }
    assert set(compare(board, theirs)) == expected
    layers = ["Edge.Cuts", "F.SilkS", "B.SilkS", "F.CrtYd", "B.CrtYd", "F.Fab", "B.Fab"]
    ours, kicad = drawings(board, layers), drawings(theirs, layers)
    assert not kicad - ours
    # KiCad makes zones of the two filled rectangles.
    assert [(kind, layer) for kind, layer, *_ in ours - kicad] == [("polygon", "F.SilkS")] * 2
    assert texts(board, layers) == texts(theirs, layers) and len(board.texts) == 4


# ----------------------------------------------------------------------- a real board


@pytest.fixture(scope="module")
def real() -> tuple[PCBDesign, str]:
    if not REAL.exists():
        pytest.skip(f"{REAL.name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    return parse_pcb(REAL), REAL.read_text(encoding="utf-8")


def test_real_board_has_what_the_text_has(real):
    d, text = real
    assert d.source.format_version == re.search(r'<eagle version="([^"]+)"', text)[1]
    assert d.stats.component_count == len(re.findall(r"^<element ", text, re.M))
    signals = text[text.index("<signals>") : text.index("</signals>")]
    assert len(d.nets) == signals.count("<signal ")
    assert d.stats.via_count == signals.count("<via ")
    assert d.stats.track_count == signals.count("<wire ") - len(re.findall(r'<wire [^>]*layer="19"', signals))
    assert sum(z.net is not None for z in d.zones) == signals.count("<polygon ")
    connected = [p for c in d.components for p in c.pads if p.net]
    assert len(connected) == signals.count("<contactref ")
    assert {w.code for w in d.warnings} == {"not_shown", "open_outline"}  # a slot is drawn with two lines on its edge


def test_real_tracks_end_on_their_own_copper(real):
    """This only holds if parts and pads are turned and mirrored right."""
    d, _ = real
    pads = [p for c in d.components for p in c.pads if p.net]
    for t in d.tracks:
        for end, other in ((t.start, t.end), (t.end, t.start)):
            on_pad = any(
                p.net == t.net and t.layer in p.layers and math.dist(xy(end), copper_centre(p)) <= max(xy(p.size)) / 2
                for p in pads
            )
            on_via = any(v.net == t.net and math.dist(xy(end), xy(v.position)) <= v.diameter / 2 for v in d.vias)
            on_track = any(
                u is not t and u.net == t.net and u.layer == t.layer and segment_distance(end, u) <= u.width / 2
                for u in d.tracks
            )
            assert on_pad or on_via or on_track, (t.net, t.layer, end, other)


def segment_distance(p: Point, t: Track) -> float:
    dx, dy = t.end.x - t.start.x, t.end.y - t.start.y
    length = dx * dx + dy * dy
    k = min(max(((p.x - t.start.x) * dx + (p.y - t.start.y) * dy) / length, 0), 1) if length else 0
    return math.dist(xy(p), (t.start.x + k * dx, t.start.y + k * dy))


# ----------------------------------------------------------------------- variations


def eagle(
    *, plain: str = "", packages: str = "", elements: str = "", signals: str = "", rules: str | None = "",
    head: str = "", version: str = "7.7.0",
) -> bytes:  # fmt: skip
    layers = "".join(
        f'<layer number="{n}" name="{name}" active="{active}"/>'
        for n, name, active in [(1, "Top", "yes"), (2, "Route2", "no"), (3, "Route3", "no"), (15, "Route15", "no"),
                                (16, "Bottom", "yes"), (20, "Dimension", "yes"), (21, "tPlace", "yes")]
    )  # fmt: skip
    dru = "" if rules is None else f"<designrules>{rules}</designrules>"
    return (
        f'<?xml version="1.0" encoding="utf-8"?><!DOCTYPE eagle SYSTEM "eagle.dtd"><eagle version="{version}"><drawing>'
        f"<layers>{layers}</layers><board>{head}<plain>{plain}</plain><libraries><library name='L'><packages>{packages}"
        f"</packages></library></libraries>{dru}<elements>{elements}</elements><signals>{signals}</signals></board>"
        "</drawing></eagle>"
    ).encode()


def read(**board: str) -> PCBDesign:
    return parse_pcb(eagle(**board), filename="b.brd")


FOUR = '<param name="layerSetup" value="[2:1*2+(15*16)]"/>'


def test_inner_layers_and_blind_vias():
    via = '<via x="1" y="{}" extent="{}" drill="0.3"/>'
    d = read(
        rules=FOUR,
        signals=f'<signal name="A">{via.format(1, "1-16")}{via.format(2, "1-2")}{via.format(3, "2-15")}'
        '<wire x1="0" y1="0" x2="5" y2="0" width="0.2" layer="15"/></signal>',
    )
    copper = [(la.index, la.name, la.side) for la in d.layers if la.kind == "copper"]
    assert copper == [(1, "F.Cu", "top"), (2, "In1.Cu", "inner"), (15, "In2.Cu", "inner"), (16, "B.Cu", "bottom")]
    assert [(v.layers, v.via_type) for v in d.vias] == [
        (["F.Cu", "B.Cu"], "through"), (["F.Cu", "In1.Cu"], "blind"), (["In1.Cu", "In2.Cu"], "blind"),
    ]  # fmt: skip
    assert d.tracks[0].layer == "In2.Cu"
    assert d.stackup is None and d.stats.board_thickness is None  # which of the 16 values belong to it isn't documented


def test_copper_on_a_layer_that_is_not_in_the_setup():
    d = read(signals='<signal name="A"><wire x1="0" y1="0" x2="5" y2="0" width="0.2" layer="3"/></signal>')
    assert [la.name for la in d.layers if la.kind == "copper"] == ["F.Cu", "In1.Cu", "B.Cu"]
    assert "unlisted_layer" in {w.code for w in d.warnings}


PIN = '<package name="P"><pad name="1" x="0" y="0" drill="1" diameter="2" shape="{}"{}/></package>'


@pytest.mark.parametrize(
    ("rules", "shape", "first", "rot", "expected"),
    [
        ({}, "octagon", "", "R0", "octagon"),
        ({"psTop": 1}, "octagon", "", "R0", "circle"),
        ({"psTop": 1}, "octagon", "", "MR0", "octagon"),  # that rule is for the top
        ({"psBottom": 0}, "round", "", "MR0", "rect"),
        ({"psTop": 1, "psFirst": 0}, "round", ' first="yes"', "R0", "rect"),
        ({"psTop": 1, "psFirst": 0}, "octagon", "", "R0", "circle"),
        ({"psTop": 0}, "long", "", "R0", "oval"),  # shapes with a direction keep it
    ],
)
def test_rules_that_set_the_shape_of_pads(rules, shape, first, rot, expected):
    d = read(
        packages=PIN.format(shape, first),
        elements=f'<element name="J1" library="L" package="P" value="" x="0" y="0" rot="{rot}"/>',
        rules="".join(f'<param name="{k}" value="{v}"/>' for k, v in rules.items()),
    )
    assert d.components[0].pads[0].shape == expected


def test_a_board_without_rules_says_whose_it_uses():
    d = read(rules=None, signals='<signal name="A"><via x="0" y="0" extent="1-16" drill="0.3"/></signal>')
    assert "missing_rules" in {w.code for w in d.warnings}
    assert d.vias[0].diameter == pytest.approx(0.3 + 2 * 0.2032)  # 8 mil, EAGLE's own least ring
    assert d.constraints.rules is None


def test_packages_of_the_same_name_in_two_managed_libraries():
    text = eagle(
        elements='<element name="U1" library="L" library_urn="urn:b" package="P" value="" x="0" y="0"/>'
    ).decode()
    package = '<packages><package name="P"><smd name="{}" x="0" y="0" dx="1" dy="1" layer="1"/></package></packages>'
    libraries = "".join(f'<library name="L" urn="urn:{u}">{package.format(u)}</library>' for u in "ab")
    text = text.replace("<libraries>", f"<libraries>{libraries}")
    assert [p.number for p in parse_pcb(text.encode(), filename="b.brd").components[0].pads] == ["b"]


def test_broken_objects_are_left_out_and_named():
    d = read(
        packages='<package name="P"><smd name="1" x="0" y="0" dx="1" dy="0" layer="1"/></package>',
        elements='<element name="U1" library="L" package="P" value="" x="0" y="0"/>'
        '<element name="U2" library="L" package="GONE" value="" x="5" y="0"/>'
        '<element name="U3" library="L" package="P" value="" x="nan" y="0"/>',
        signals='<signal name="A"><wire x1="0" y1="0" x2="1e99" y2="0" width="0.2" layer="1"/>'
        '<contactref element="U9" pad="1"/><via x="0" y="0" extent="1-5" drill="0.3"/><splotch/></signal>',
        plain='<wire x1="0" x2="1" y2="1" width="0" layer="21"/>'
        '<polygon width="0" layer="21"><vertex x="0" y="0"/></polygon>'
        '<frame x1="0" y1="0" x2="5" y2="5" columns="1" rows="1" layer="21"/><sparkle/>',
    )
    codes = [w.code for w in d.warnings]
    assert [c.reference for c in d.components] == ["U1", "U2"]
    assert not d.tracks and not d.vias and not d.graphics
    assert {"invalid_object", "missing_package", "unknown_pad", "unsupported_object", "not_shown"} <= set(codes)
    messages = " ".join(w.message for w in d.warnings)
    assert "'x' is 'nan'" in messages and "'x2' is '1e99'" in messages and "no 'y1'" in messages


def test_analysis_runs(board):
    result = default_engine().run(board)
    assert not [c for c in result.checks if c.status == "failed"]
    ran = {c.check_id for c in result.checks if c.status == "ok"}
    assert {"netclass_track_width", "copper_islands"} <= ran and "design_rules_source" not in ran
    # GND has two polygons, whose copper the file doesn't have: that isn't called a missing connection.
    nets = {f.nets[0]: f for f in result.findings if f.check_id == "copper_islands"}
    assert (nets["GND"].rule, nets["GND"].severity) == ("net_depends_on_zones", "info")
    assert (nets["VCC"].rule, nets["VCC"].severity) == ("net_not_connected", "high")


def test_tracks_narrower_than_the_class_allows():
    """In EAGLE that is an error, where KiCad's classes only have widths to begin with."""
    d = read(
        signals='<signal name="PWR" class="1"><wire x1="0" y1="0" x2="5" y2="0" width="0.3" layer="1"/>'
        '<wire x1="5" y1="0" x2="9" y2="0" width="0.5" layer="1"/></signal>',
        rules='<param name="msWidth" value="6mil"/>',
        head='<classes><class number="1" name="power" width="0.5" drill="0"/></classes>',
    )
    (f,) = [f for f in default_engine().run(d).findings if f.check_id == "netclass_track_width"]
    assert (f.severity, f.verification, f.nets) == ("medium", "verified", ["PWR"])
    assert f.evidence[0].numeric_value == 0.3 and "EAGLE" in f.explanation


def test_the_outline_is_called_what_eagle_calls_it():
    (f,) = [f for f in default_engine().run(read()).findings if f.check_id == "board_outline"]
    assert "Dimension" in f.description and "Edge.Cuts" not in f.description + (f.suggested_resolution or "")


# ------------------------------------------------------------------------ rejected


@pytest.mark.parametrize(
    ("data", "match"),
    [
        (b"\x10\x00" + b"\0" * 30, "EAGLE 6 or later"),
        (b"\x10\x80" + b"\0" * 30, "EAGLE 6 or later"),
        (b"<!DOCTYPE eagle SYSTEM 'eagle.dtd'><eagle version='9'><drawing>", "Malformed EAGLE file: line 1"),
        (b"<!DOCTYPE eagle SYSTEM 'eagle.dtd'><other/>", "top-level element"),
        (b"<eagle version='9'><drawing><schematic/></drawing></eagle>", "holds a schematic"),
        (b"<eagle version='9'><drawing><library/></drawing></eagle>", "holds a library"),
        (b"<eagle version='9'></eagle>", "holds no board"),
        (b"<eagle>" + b"<a>" * 100_000, "nested too deeply"),
        (b"<!DOCTYPE eagle [<!ENTITY a 'aaaa'>]><eagle>&a;</eagle>", "entity declarations"),
        (b"<!DOCTYPE eagle [<!ENTITY x SYSTEM 'file:///etc/passwd'>]><eagle>&x;</eagle>", "entity declarations"),
        (b"<?xml version='1.0' encoding='x-nope'?><eagle/>", "Malformed"),
    ],
)
def test_files_that_are_refused(data, match):
    with pytest.raises(UnsupportedFormatError, match=match):
        parse_pcb(data, filename="b.brd")


def test_other_files_with_the_same_ending():
    with pytest.raises(AdapterNotFoundError, match=r"\.brd, \.cvg, \.kicad_pcb, \.xml"):
        parse_pcb(b"Allegro \x00\x01", filename="b.brd")
    assert not EagleAdapter().sniff(b"<svg></svg>")
