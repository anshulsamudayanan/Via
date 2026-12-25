"""The IPC-2581 adapter: on a board written by hand for it, on small variations of one, on what KiCad exports of boards
that VIA also reads as KiCad files, and on a real board from Altium Designer.

Expected values are worked out from ``via_reference_c.xml`` with the standard's rules: Y points up, a shape is turned
counter-clockwise, then mirrored left to right, then moved. The comments show the steps.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from pathlib import Path

import pytest

from tests.engineering.kicad_reading import compare, drawings
from via_pcb import PCBDesign, UnsupportedFormatError, parse_pcb
from via_pcb import geometry as geo
from via_pcb.adapters import IPC2581Adapter
from via_pcb.analysis import default_engine
from via_pcb.analysis.shapes import copper_centre
from via_pcb.models import Component, Pad, Point

FIXTURES = Path(__file__).parent / "fixtures"
#: The same boards as KiCad files and as KiCad exports them (``scripts/kicad_ipc2581.py``).
BY_KICAD = FIXTURES / "kicad_ipc2581"


@pytest.fixture(scope="module")
def board() -> PCBDesign:
    return parse_pcb(FIXTURES / "via_reference_c.xml")


def part(d: PCBDesign, reference: str) -> Component:
    return next(c for c in d.components if c.reference == reference)


def pad(d: PCBDesign, reference: str, number: str) -> Pad:
    return next(p for p in part(d, reference).pads if p.number == number)


def xy(p: Point) -> tuple[float, float]:
    return (p.x, p.y)


def codes(d: PCBDesign) -> set[str]:
    return {w.code for w in d.warnings}


# ----------------------------------------------------------- the board made by hand


def test_source_and_counts(board):
    s = board.source
    assert (s.format, s.format_version, s.generator, s.generator_version) == ("ipc2581", "C", "A text editor", "1.0")
    assert (s.y_axis, s.filename) == ("up", "via_reference_c.xml")
    assert [(n.code, n.name) for n in board.nets] == [(1, "VCC"), (2, "SIG"), (3, "GND")]
    # Three parts and the hole that belongs to none. Pads: 2 + 3 + 3 + 1.
    assert (board.stats.component_count, board.stats.pad_count) == (4, 9)
    assert (board.stats.track_count, board.stats.via_count, board.stats.copper_layer_count) == (3, 2, 4)
    assert codes(board) == {"panel", "negative_copper", "board_holes", "not_shown", "poured_copper"}
    assert "6 copies" in next(w.message for w in board.warnings if w.code == "panel")


def test_outline(board):
    assert board.outline.closed and board.bbox is not None
    assert (board.bbox.min_x, board.bbox.min_y, board.bbox.max_x, board.bbox.max_y) == (0, -40, 60, 0)
    # 60 x 40, less a corner of 5 mm rounded off (5² - 5²π/4) and a round opening of radius 3.
    assert board.outline.area == pytest.approx(2400 - 25 * (1 - math.pi / 4) - 9 * math.pi, abs=0.1)
    arc = next(g for g in board.outline.graphics if g.kind == "arc")
    r = 5 * math.sqrt(0.5)  # from (60, 35) to (55, 40), a quarter turn counter-clockwise around (55, 35)
    assert xy(arc.points[1]) == pytest.approx((55 + r, -(35 + r)))


def test_layers(board):
    names = [(la.name, la.user_name, la.kind.value) for la in board.layers]
    # The copper from top to bottom, which is in the stackup's sequence and not in its order.
    assert names[:4] == [("F.Cu", "TOP", "copper"), ("In1.Cu", "GND", "copper"), ("In2.Cu", "PWR", "copper"),
                         ("B.Cu", "BOTTOM", "copper")]  # fmt: skip
    assert ("F.CrtYd", "PLACE_T", "courtyard") in names and ("NOTES", None, "documentation") in names
    assert not {"UNUSED", "DRILL_1_4", "ROUT", "DIEL_1"} & {n for n, _, _ in names}


def test_stackup(board):
    assert board.constraints.board_thickness == 1.6
    assert [(la.name, la.type, la.thickness) for la in board.stackup.layers] == [
        ("F.Cu", "copper", 0.035), ("DIEL_1", "core", 0.2), ("In1.Cu", "copper", 0.035), ("DIEL_2", "prepreg", 1.06),
        ("In2.Cu", "copper", 0.035), ("DIEL_3", "core", 0.2), ("B.Cu", "copper", 0.035),
    ]  # fmt: skip
    core, prepreg = board.stackup.layers[1], board.stackup.layers[3]
    assert (core.material, core.epsilon_r, core.loss_tangent) == ("FR408", 3.7, 0.009)
    assert (prepreg.material, prepreg.epsilon_r, prepreg.loss_tangent) == (None, None, None)


def test_part_that_is_turned(board):
    r1 = part(board, "R1")
    assert (xy(r1.position), r1.rotation, r1.side, r1.layer, r1.footprint) == ((10, -10), 90, "top", "F.Cu", "CHIP")
    assert (r1.value, r1.attributes) == ("10k", ["smd"])
    assert r1.properties == {"Description": "Resistor", "Power": "0.1 W", "Part": "RES-10K"}
    one, two = r1.pads
    assert (one.type, one.shape, xy(one.position), one.rotation, xy(one.size)) == (
        "smd", "rect", (10, -9), 90, (1, 1.2))  # fmt: skip
    assert (one.net, one.layers) == ("VCC", ["F.Cu", "F.Paste", "F.Mask"])
    # The opening is 1.1 x 1.3, the paste 0.94 x 1.14.
    assert (one.solder_mask_margin, one.solder_paste_margin) == (0.05, -0.03)
    # Pad 2 doesn't say its net, the netlist does; and no other layer has it.
    assert (two.net, two.layers, two.solder_mask_margin) == ("SIG", ["F.Cu"], None)
    # Its line on the silkscreen from (-1.5, 0.8) to (1.5, 0.8), a quarter turn: (-0.8, -1.5) and (-0.8, 1.5).
    line, courtyard = r1.graphics
    assert (line.layer, line.width, [xy(p) for p in line.points]) == ("F.SilkS", 0.15, [(9.2, -8.5), (9.2, -11.5)])
    assert (courtyard.layer, courtyard.kind, courtyard.filled, courtyard.width) == ("F.CrtYd", "polygon", False, 0.05)


def test_part_on_the_bottom(board):
    u1 = part(board, "U1")
    # Turned by 90° and then mirrored. Seen from above, and with the model's own order, that is 180° - 90°.
    assert (u1.side, u1.layer, xy(u1.position), u1.rotation) == ("bottom", "B.Cu", (30, -20), 90)
    assert (u1.value, u1.attributes) == (None, ["smd", "dnp"])  # populate="false"
    one, two, three = u1.pads
    # The pad's own turn of 60°, then mirrored: 180° - 60° = 120°, and a rectangle looks the same after half a turn.
    assert (one.shape, one.rotation % 180, one.roundrect_ratio, one.net) == ("roundrect", 120, 0.25, "SIG")
    assert (two.shape, xy(two.size), two.net, two.layers) == ("chamfered_rect", (2, 1), None, ["B.Cu"])
    # An L of 2 x 2 with its inner corner in its middle. The pad is a square of 1 in it, in the corner at (-0.5, -0.5):
    # turned that is (0.5, -0.5), mirrored (-0.5, -0.5), at (28.5, 17.5). All of the copper is a drawing.
    assert (three.shape, xy(three.size), xy(three.position), three.net) == ("custom", (1, 1), (28.5, -17.5), "GND")
    (copper,) = [g for g in board.graphics if g.layer == "B.Cu" and g.kind == "polygon"]
    assert (copper.net, copper.filled) == ("GND", True)
    assert geo.polygon_area([xy(p) for p in copper.points]) == pytest.approx(3)


def test_part_with_holes(board):
    j1 = part(board, "J1")
    assert (j1.value, j1.attributes, j1.properties) == ("Header", ["through_hole"], {"HEIGHT": "8", "Part": "CON-3"})
    one, two, three = j1.pads
    # 0.0629921260 inch. The clearance on the negative layer isn't copper.
    assert (one.type, one.shape, xy(one.size), one.drill.diameter) == ("through_hole", "circle", (1.6, 1.6), 0.8)
    assert (one.layers, one.net) == (["F.Cu", "In1.Cu", "B.Cu"], "VCC")
    # A slot of 1.5 x 0.7, a quarter turn from the pad.
    assert (two.shape, xy(two.size), two.drill.diameter, two.drill.slot_length) == ("oval", (1.6, 2.4), 0.7, 1.5)
    # The copper is around (25.53, 30), the hole at (25.08, 30).
    assert (xy(three.position), three.drill.diameter, xy(three.drill.offset)) == ((25.08, -30), 0.9, (0.45, 0))
    assert copper_centre(three) == pytest.approx((25.53, -30))

    hole = part(board, "HOLE1").pads[0]
    assert (hole.type, xy(hole.position), hole.drill.diameter, hole.net) == ("npth", (5, -35), 3.2, None)


def test_tracks_and_vias(board):
    line, arc, back = board.tracks
    assert (line.net, line.layer, line.width, xy(line.start), xy(line.end)) == (
        "SIG", "F.Cu", 0.25, (10, -11), (10, -15))  # fmt: skip
    # Clockwise from (10, 15) to (12, 17) around (12, 15): a quarter of a circle with a radius of 2.
    r = 2 * math.sqrt(0.5)
    assert (arc.kind, arc.length) == ("arc", pytest.approx(math.pi, abs=1e-6))
    assert xy(arc.mid) == pytest.approx((12 - r, -(15 + r)), abs=1e-6)
    assert (back.layer, back.net, xy(back.start), xy(back.end)) == ("B.Cu", "VCC", (40, -10), (40, -15))

    through, blind = board.vias
    assert (xy(through.position), through.net, through.via_type) == ((40, -10), "VCC", "through")
    # Its ring is 0.6 on the top and 0.7 on the bottom, where the copper is drawn as well.
    assert (through.diameter, through.drill, through.layers) == (0.6, 0.3, ["F.Cu", "B.Cu"])
    (larger,) = [g for g in board.graphics if g.layer == "B.Cu" and g.kind == "circle"]
    assert (larger.net, larger.filled, xy(larger.points[0]), xy(larger.points[1])) == (
        "VCC", True, (40, -10), (40.35, -10))  # fmt: skip
    # The layer of its drill goes from GND to TOP.
    assert (xy(blind.position), blind.via_type, blind.layers) == ((42, -10), "blind", ["F.Cu", "In1.Cu"])
    assert (blind.diameter, blind.drill, blind.net) == (0.5, 0.2, "SIG")


def test_copper_areas(board):
    zones = {(z.net, z.layers[0]): z for z in board.zones}
    assert len(zones) == len(board.zones) == 4
    # 4 x 1, turned by a quarter around its own origin and then moved to (40, 10).
    small = zones["VCC", "F.Cu"]
    assert {xy(p) for p in small.outline} == {(40, -10), (40, -14), (39, -14), (39, -10)}
    # 58 x 20 with an opening of 2 x 2, which hangs on the edge by a slit of no width.
    plane = zones["GND", "In1.Cu"]
    assert (plane.area, len(plane.outline)) == (1160, 4)
    assert geo.polygon_area(plane.fills[0].corners()) == pytest.approx(1160 - 4)
    # Hatched: how much of it is copper isn't said. Drawn as a negative: there is copper of VCC, but not where; that
    # GND keeps clear of the layer isn't mistaken for GND being on it.
    hatched, negative = zones["GND", "B.Cu"], zones["VCC", "In2.Cu"]
    assert (hatched.hatched, hatched.fills, hatched.area) == (True, None, 25)
    assert (negative.filled, negative.fills) == (True, None)


def test_drawings(board):
    r3 = round(math.sqrt(3) / 2, 3)
    s = round(math.sqrt(0.5), 3)

    def polygon(*points: tuple[float, float]):
        return ("polygon", "F.SilkS", 0.0, *sorted((round(x, 3), round(-y, 3)) for x, y in points))

    found = drawings(board, ["F.SilkS"])
    expected = {
        ("arc", "F.SilkS", 0.15, (14, -5), (16, -5), (15, -6)),  # counter-clockwise from the right: over the top
        ("circle", "F.SilkS", 0.25, (20, -5), (1, 0)),
        # Both have a corner at the top; the length is from corner to corner.
        polygon((25, 6), (25 + r3, 5.5), (25 + r3, 4.5), (25, 4), (25 - r3, 4.5), (25 - r3, 5.5)),
        polygon((30, 6), (30 + s, 5 + s), (31, 5), (30 + s, 5 - s), (30, 4), (30 - s, 5 - s), (29, 5), (30 - s, 5 + s)),
        polygon((34, 3.5), (36, 3.5), (35, 6.5)),
        polygon((41, 5), (40, 6.5), (39, 5), (40, 3.5)),
        polygon((45, 5), (47, 5), (47, 6), (45, 6)),
        ("line", "F.SilkS", 0.2, (49, -5), (51, -5)),  # of the user's shape, with its ring
    }
    assert expected <= found and len(found) == len(expected) + 2  # and the line of R1
    ring = next(g for g in board.graphics if g.arcs)
    assert geo.polygon_area([xy(p) for p in ring.points]) == pytest.approx(math.pi * (1 - 0.25), rel=0.01)

    # A fiducial and the opening around it, and a line that is outside the board.
    assert drawings(board, ["F.Cu"]) == {("circle", "F.Cu", 0.0, (5, -5), (0.5, 0))}
    assert drawings(board, ["F.Mask"]) == {("circle", "F.Mask", 0.0, (5, -5), (1, 0))}
    assert drawings(board, ["NOTES"]) == {("line", "NOTES", 0.15, (0, 5), (60, 5))}


def test_analysis_runs(board):
    result = default_engine().run(board)
    assert not [c for c in result.checks if c.status == "error"]
    skipped = {c.check_id: c.message for c in result.checks if c.status == "skipped"}
    assert "net classes" in skipped["netclass_track_width"] and "KiCad" in skipped["design_rules_source"]
    nets = {f.nets[0]: f for f in result.findings if f.check_id == "copper_islands"}
    # VCC and GND have areas whose copper isn't known. SIG has none: R1 isn't joined to U1.
    assert (nets["VCC"].rule, nets["GND"].rule) == ("net_depends_on_zones", "net_depends_on_zones")
    assert nets["SIG"].rule == "net_not_connected"


# ---------------------------------------------------------- the same board as KiCad has it


def poured(d: PCBDesign) -> dict[tuple[str | None, str], float]:
    """How much copper the zones of each net have on each layer."""
    out: Counter[tuple[str | None, str]] = Counter()
    for f in (f for z in d.zones for f in z.fills or ()):
        net = next(z.net for z in d.zones if f in (z.fills or ()))
        out[net, f.layer] += geo.polygon_area(f.corners())
    return {k: pytest.approx(v, rel=1e-3) for k, v in out.items()}


def test_kicad_export_is_the_same_board():
    ours, theirs = parse_pcb(BY_KICAD / "via_reference_v8.xml"), parse_pcb(FIXTURES / "via_reference_v8.kicad_pcb")
    assert (ours.source.generator, ours.source.generator_version) == ("KiCad", "9.0.6")
    assert compare(ours, theirs) == []  # C1 on the bottom among them, which KiCad mirrors before it turns it
    assert poured(ours) == poured(theirs) and poured(ours)
    assert (ours.bbox, ours.outline.area, ours.constraints.board_thickness) == (
        theirs.bbox, theirs.outline.area, theirs.constraints.board_thickness)  # fmt: skip
    assert drawings(theirs, ["F.SilkS", "F.Fab"]) <= drawings(ours, ["F.SilkS", "F.Fab"])  # and the texts, as lines
    assert codes(ours) == {"poured_copper"}


def test_kicad_export_with_every_kind_of_pad():
    """What is different is what the format or KiCad's export loses, and nothing else."""
    ours = parse_pcb(BY_KICAD / "via_everything_v9.xml")
    differences = compare(ours, parse_pcb(FIXTURES / "via_everything_v9.kicad_pcb"))
    known = [
        # A pad that is turned and has its hole off-centre: KiCad moves the copper without turning the offset.
        r"U1 pad 1: (position|copper|drill) is",
        r"(U1 pad 2|J1 pad 1): (shape is chamfered_rect, KiCad has roundrect|corner is None)",
        r"U1 pad [36]: (size is|shape is custom, KiCad has trapezoid)",
        r"U1 pad 4: size is",  # of any shape: VIA has a rectangle inside it, KiCad the one that the user drew first
        r"U1 pad 6: layers is \('F.Cu', 'F.Mask'\)",  # KiCad 10 adds the opening
        r"U1 pad 3: net is SIG__A_, KiCad has SIG \"A\"",  # revision B has fewer characters in names
        r"\d+ components, KiCad has",
    ]
    assert [d for d in differences if not any(re.match(k, d) for k in known)] == []
    assert "pads_misplaced" in codes(ours)
    assert part(ours, "U1").attributes[0] == "through_hole"


# ----------------------------------------------------------------- a board from Altium


def test_altium_board():
    d = parse_pcb(FIXTURES / "altium/LDO-PCB.cvg")
    assert (d.source.format_version, d.source.generator) == ("A", None)
    assert [(c.reference, len(c.pads)) for c in sorted(d.components, key=lambda c: c.reference)] == [
        ("C1", 2), ("C2", 2), ("J1", 4), ("J2", 4), ("U1", 5)]  # fmt: skip
    assert {n.name for n in d.nets} == {"+5V", "+3V3", "GND"}  # and not "No Net"
    c1 = part(d, "C1")
    assert (c1.footprint, c1.rotation, c1.side) == ("FP-CC0805-0_85-MFG", 270, "top")
    assert c1.properties["Description"] == "CAP CER 1UF 10V X7R 0805"
    one = pad(d, "C1", "1")
    assert (one.net, xy(one.position), one.rotation) == ("+5V", (148.971, -43.251999), 270)
    assert (one.shape, xy(one.size), one.layers) == ("rect", (0.950001, 1.399997), ["F.Cu", "F.Paste", "F.Mask"])
    assert pad(d, "J1", "3").net is None
    # Each hole is in a padstack and on the drill guide. The land is as large as the hole; the file says so.
    assert len(d.vias) == 5 and {(v.diameter, v.drill, v.net) for v in d.vias} == {(0.7112, 0.7112, "GND")}
    # FR-4 as a "conductor" on no side: the core of a board with two layers.
    assert [la.name for la in d.layers if la.kind == "copper"] == ["F.Cu", "B.Cu"]
    assert [(la.type, la.material) for la in d.stackup.layers if la.type in {"copper", "dielectric"}] == [
        ("copper", None), ("dielectric", "FR-4"), ("copper", None)]  # fmt: skip
    assert d.outline.closed and d.constraints.board_thickness == pytest.approx(0.41148)


# ------------------------------------------------------------------------ variations


def ipc(
    features: str = "",
    *,
    layers: str = "",
    step: str = "",
    content: str = "",
    profile: str = '<PolyStepSegment x="9" y="0"/><PolyStepSegment x="9" y="9"/><PolyStepSegment x="0" y="9"/>',
    units: str = "MILLIMETER",
    software: str = "",
    root: str = 'revision="C"',
    mode: str = "USERDEF",
) -> bytes:
    return f"""<?xml version="1.0"?><IPC-2581 {root}><Content><FunctionMode mode="{mode}"/>{content}</Content>
<HistoryRecord><FileRevision><SoftwarePackage name="{software}"/></FileRevision></HistoryRecord>
<Ecad><CadHeader units="{units}"/><CadData>
<Layer name="T" layerFunction="SIGNAL" side="TOP" polarity="POSITIVE"/>
<Layer name="B" layerFunction="SIGNAL" side="BOTTOM" polarity="POSITIVE"/>
<Layer name="D" layerFunction="DRILL" side="ALL" polarity="POSITIVE"/>
<Layer name="S" layerFunction="SILKSCREEN" side="TOP" polarity="POSITIVE"/>{layers}
<Step name="B"><Profile><Polygon><PolyBegin x="0" y="0"/>{profile}</Polygon></Profile>{step}{features}</Step>
</CadData></Ecad></IPC-2581>""".encode()


def on(layer: str, *sets: str) -> str:
    return f'<LayerFeature layerRef="{layer}">{"".join(sets)}</LayerFeature>'


def lands(*spots: tuple[float, float], net: str = "N", pin: str = "", d: float = 1) -> str:
    pads = "".join(f'<Pad><Location x="{x}" y="{y}"/><Circle diameter="{d}"/>{pin}</Pad>' for x, y in spots)
    return f'<Set net="{net}">{pads}</Set>'


def hole(x: float, y: float, d: float = 0.5, status: str = "VIA", net: str = "N") -> str:
    return f'<Set net="{net}"><Hole diameter="{d}" platingStatus="{status}" x="{x}" y="{y}"/></Set>'


LINE = (
    '<Features><Line startX="1" startY="1" endX="5" endY="1"><LineDesc lineWidth="0.2" lineEnd="ROUND"/></Line>'
    "</Features>"
)
SQUARE = ('<PolyBegin x="1" y="1"/><PolyStepSegment x="5" y="1"/><PolyStepSegment x="5" y="5"/>'
          '<PolyStepSegment x="1" y="5"/><PolyStepSegment x="1" y="1"/>')  # fmt: skip


def read(*args, **kw) -> PCBDesign:
    return parse_pcb(ipc(*args, **kw), filename="b.xml")


def test_units():
    inch = read(on("T", f'<Set net="N">{LINE}</Set>'), units="INCH")
    assert (inch.tracks[0].width, xy(inch.tracks[0].end), inch.bbox.max_x) == (5.08, (127, -25.4), 228.6)
    micron = read(on("T", f'<Set net="N">{LINE}</Set>'), units="MICRON")
    assert (micron.tracks[0].width, xy(micron.tracks[0].end)) == (0.0002, (0.005, -0.001))
    with pytest.raises(UnsupportedFormatError, match="units are 'FURLONG'"):
        read(units="FURLONG")


def part_on_the_bottom(at: tuple[float, float] | None, software: str) -> PCBDesign:
    """A part with one pin at (2, 1), turned by a quarter and mirrored, at (5, 5)."""
    step = ('<Package name="P"><Pin number="1"><Location x="2" y="1"/></Pin></Package>'
            '<Component refDes="U1" packageRef="P" layerRef="B"><Xform rotation="90" mirror="true"/>'
            '<Location x="5" y="5"/></Component>')  # fmt: skip
    pin = '<PinRef componentRef="U1" pin="1"/>'
    return read(on("B", lands(at, pin=pin)) if at else "", step=step, software=software)


@pytest.mark.parametrize(
    ("at", "software", "rotation"),
    [
        # Turned first: (2, 1) -> (-1, 2) -> (1, 2). Mirrored first: (2, 1) -> (-2, 1) -> (-1, -2).
        ((6, 7), "", 90),
        ((4, 3), "", 270),
        ((6, 7), "KiCad", 90),  # what the pads show counts more than who wrote it
        (None, "", 90),  # nothing to see: as the standard has it, or as KiCad does it
        (None, "KiCad", 270),
    ],
)
def test_which_way_round_parts_are_mirrored(at, software, rotation):
    assert part_on_the_bottom(at, software).components[0].rotation == rotation


def test_layers_of_all_kinds():
    layers = (
        '<Layer name="In1.Cu" layerFunction="DOCUMENT" side="NONE"/>'  # not a copper layer, whatever it is called
        '<Layer name="S2" layerFunction="LEGEND" side="TOP"/>'
        '<Layer name="CORE" layerFunction="CONDUCTOR" side="NONE"/>'
    )
    d = read(on("In1.Cu", f"<Set>{LINE}</Set>") + on("Lost", f"<Set>{LINE}</Set>"), layers=layers)
    names = {la.name: la for la in d.layers}
    assert [la.name for la in d.layers if la.kind == "copper"] == ["F.Cu", "B.Cu"]
    assert (names["F.SilkS"].user_name, names["In1.Cu"].kind) == ("S, S2", "documentation")
    assert names["Lost"].kind == "user" and codes(d) == {"unlisted_layer"}


def test_copper_layers_from_the_bottom_up():
    text = ipc().decode()
    top, bottom = re.findall(r'<Layer name="[TB]".*?/>', text)
    middle = '<Layer name="M{}" layerFunction="SIGNAL" side="INTERNAL"/>'
    text = text.replace(top, "").replace(bottom, bottom + middle.format(1) + middle.format(2) + top)
    d = parse_pcb(text.encode())
    assert [la.user_name for la in d.layers if la.kind == "copper"] == ["T", "M2", "M1", "B"]


def test_holes_without_a_part():
    d = read(
        on("T", lands((2, 2), (4, 4)))
        + on("B", lands((2, 2), (4, 4)))
        + on("D", hole(2, 2), hole(4, 4, status="PLATED"), hole(6, 6), hole(8, 8, 3, "PLATED"), hole(2, 2))
    )
    # The third has no copper; the fourth neither, and isn't a via. The last one is the first again.
    assert [(xy(v.position), v.diameter) for v in d.vias] == [((2, -2), 1), ((4, -4), 1), ((6, -6), 0.5)]
    assert codes(d) == {"plated_holes", "via_land", "board_holes"}
    assert (part(d, "HOLE1").pads[0].type, part(d, "HOLE1").pads[0].net) == ("through_hole", "N")


def test_a_hole_that_only_the_padstack_has():
    stack = '<PadStackDef name="V"><PadstackHoleDef diameter="0.4" platingStatus="VIA" x="0" y="0"/></PadStackDef>'
    pads = lands((3, 3)).replace("<Pad>", '<Pad padstackDefRef="V">')
    d = read(on("T", pads) + on("B", pads), step=stack)
    assert [(xy(v.position), v.drill, v.layers) for v in d.vias] == [((3, -3), 0.4, ["F.Cu", "B.Cu"])]


def test_a_via_in_a_pad():
    """The pad stays a pad on one layer, and the via is one of its own, whether or not it names the pin."""
    step = '<Component refDes="U1" packageRef="P" layerRef="T"><Location x="3" y="3"/></Component>'
    pin = '<PinRef componentRef="U1" pin="1"/>'
    ring = lands((3, 3), d=0.6)
    d = read(on("T", lands((3, 3), pin=pin, d=2), ring) + on("B", ring) + on("D", hole(3, 3, 0.3)), step=step)
    ((only,), (via,)) = d.components[0].pads, d.vias
    assert (only.type, only.size.x, only.drill, via.diameter) == ("smd", 2, None, 0.6)


def test_copper_that_is_larger_on_one_layer():
    """A via with a test pad on the back, and a pin with a larger pad there: the model has the smaller one."""
    step = '<Component refDes="J1" packageRef="P" layerRef="T"><Location x="6" y="3"/></Component>'
    pin = '<PinRef componentRef="J1" pin="1"/>'
    square = lands((6, 3), pin=pin).replace('<Circle diameter="1"/>', '<RectCenter width="2" height="2"/>')
    top = on("T", lands((3, 3), d=0.6), square)
    bottom = on("B", lands((3, 3), d=1.2), lands((6, 3), pin=pin, d=1.5))
    d = read(top + bottom + on("D", hole(3, 3, 0.3), hole(6, 3, 0.8, "PLATED")), step=step)
    (via,), (pin_,) = d.vias, d.components[0].pads
    assert (via.diameter, pin_.shape, pin_.size.x, pin_.layers) == (0.6, "circle", 1.5, ["F.Cu", "B.Cu"])
    assert [(g.kind, g.layer, g.net, g.filled) for g in d.graphics] == [
        ("rect", "F.Cu", "N", True), ("circle", "B.Cu", "N", True)]  # fmt: skip


def test_names_that_mean_no_net():
    """Altium writes "No Net", and Allegro makes up a name for each thing without one."""
    d = read(on("T", lands((2, 2), net="No Net"), lands((4, 4), net="Unused_00000257C8639968"), lands((6, 6))))
    assert ([n.name for n in d.nets], [g.net for g in d.graphics]) == (["N"], [None, None, "N"])


def test_slots():
    slot = '<Set net="N"><Slot platingStatus="NONPLATED">{}</Slot></Set>'
    # 4 x 2, drawn as an edge: straight from (3, 1) to (5, 1), around (5, 2), back and around (3, 2).
    edge = ('<Outline><Polygon><PolyBegin x="3" y="1"/><PolyStepSegment x="5" y="1"/>'
            '<PolyStepCurve x="5" y="3" centerX="5" centerY="2" clockwise="false"/><PolyStepSegment x="3" y="3"/>'
            '<PolyStepCurve x="3" y="1" centerX="3" centerY="2" clockwise="false"/></Polygon></Outline>')  # fmt: skip
    square = f"<Outline><Polygon>{SQUARE}</Polygon></Outline>"
    d = read(on("D", slot.format(edge), slot.format(square)))
    only = part(d, "HOLE1").pads[0]
    assert (only.type, only.shape, xy(only.position)) == ("npth", "oval", (4, -2))
    assert (only.drill.diameter, only.drill.slot_length) == pytest.approx((4, 2), abs=0.01)
    assert only.rotation % 180 == 0
    # One with corners isn't a slot in the model. It is drawn, and named.
    assert codes(d) == {"board_holes", "hole_shape"} and [g.layer for g in d.graphics] == ["D"]


def test_copper_that_is_taken_away():
    area = f"<Features><Contour><Polygon>{SQUARE}</Polygon></Contour></Features>"
    d = read(on("T", f'<Set net="N">{area}</Set>', f'<Set polarity="NEGATIVE">{LINE}</Set>'))
    assert (len(d.zones), d.zones[0].fills, d.tracks, d.graphics) == (1, None, [], [])
    assert "negative_copper" in codes(d)


def test_planes_that_are_drawn_as_a_negative():
    """Allegro lists each pin on such a layer. Its net is on the plane if copper is left at the edge of its hole."""
    plane = '<Layer name="P" layerFunction="PLANE" side="INTERNAL" polarity="NEGATIVE"/>'
    corner = '<PolyBegin x="0.2" y="0.2"/><PolyStepSegment x="0.6" y="0.2"/><PolyStepSegment x="0.2" y="0.6"/>'
    # Four triangles around the hole, with gaps for the spokes; the box around all of them covers it.
    spokes = "".join(
        f'<Contour><Polygon><Xform rotation="{turn}"/>{corner}</Polygon></Contour>' for turn in (0, 90, 180, 270)
    )
    relief = f'<EntryUser id="TR"><UserSpecial>{spokes}</UserSpecial></EntryUser>'
    at = '<Set net="{}"><Pad><Location x="{}" y="3"/>{}</Pad></Set>'
    shapes = {
        "CLEAR": '<Circle diameter="0.8"/>',
        "SQUARE": '<RectCenter width="0.8" height="0.8"/>',
        "RELIEF": '<UserPrimitiveRef id="TR"/>',
        "CONTACT": '<Circle diameter="0.1"/>',
        "BROKEN": '<StandardPrimitiveRef id="GONE"/>',
    }
    features = on("P", *(at.format(net, 2 * i, shape) for i, (net, shape) in enumerate(shapes.items())))
    drilled = on("D", *(hole(2 * i, 3, net=net) for i, net in enumerate(shapes)))
    content = f'<DictionaryUser units="MILLIMETER">{relief}</DictionaryUser>'
    d = read(features + drilled, layers=plane, content=content)
    assert [(z.net, z.layers, z.fills) for z in d.zones] == [
        ("RELIEF", ["In1.Cu"], None),
        ("CONTACT", ["In1.Cu"], None),
        ("BROKEN", ["In1.Cu"], None),
    ]
    assert "negative_copper" in codes(d) and not d.graphics
    # In a file without holes nobody can tell, so it can be any of them.
    assert len(read(features, layers=plane, content=content).zones) == 5


@pytest.mark.parametrize(
    ("mode", "more", "known"),
    [
        ("ASSEMBLY", "", False),
        ("TEST", "", False),
        ("USERDEF", "", True),
        ("ASSEMBLY", '<Layer name="M" layerFunction="SIGNAL" side="INTERNAL"/>', True),
        ("ASSEMBLY", '<Stackup><StackupGroup><StackupLayer layerOrGroupRef="T"/></StackupGroup></Stackup>', True),
    ],
)
def test_exports_without_the_inner_copper(mode, more, known):
    """Allegro's exports for assembly and test have two copper layers, however many the board has."""
    step = '<Component refDes="U1" packageRef="P" layerRef="T"><Location x="3" y="3"/></Component>'
    pins = "".join(lands((2 * i, 3), pin=f'<PinRef componentRef="U1" pin="{i}"/>') for i in (1, 2))
    d = read(on("T", pins), layers=more, step=step, mode=mode)
    result = default_engine().run(d)
    assert ("outer_copper_only" not in codes(d)) is known
    assert ("net_not_connected" in {f.rule for f in result.findings}) is known
    assert ("copper_islands" in {c.check_id for c in result.checks if c.status == "skipped"}) is not known


def test_the_outline_layer_and_the_profile():
    """KiCad leaves openings out of the profile. The outline layer has them, if it is the same outline."""
    layer = '<Layer name="E" layerFunction="BOARD_OUTLINE" side="ALL"/>'
    closed = "<Features><Polyline>{}</Polyline></Features>"
    edge = ('<PolyBegin x="0" y="0"/><PolyStepSegment x="9" y="0"/><PolyStepSegment x="9" y="9"/>'
            '<PolyStepSegment x="0" y="9"/><PolyStepSegment x="0" y="0"/>')  # fmt: skip
    opening = closed.format(SQUARE)
    d = read(on("E", f"<Set>{closed.format(edge)}{opening}</Set>"), layers=layer)
    assert (d.outline.closed, d.outline.area) == (True, 81 - 16)
    # Only something else on that layer: the profile is the board, and the drawing stays one.
    d = read(on("E", f"<Set>{opening}</Set>"), layers=layer)
    assert (d.outline.area, {g.layer for g in d.graphics}) == (81, {"E"})
    assert next(la for la in d.layers if la.name == "E").kind == "documentation"
    # Without a profile there is only the layer.
    text = re.sub(rb"<Profile>.*</Profile>", b"", ipc(on("E", f"<Set>{opening}</Set>"), layers=layer))
    assert parse_pcb(text, filename="b.xml").outline.area == 16


def test_line_width_and_place():
    """A set can say how wide its lines are; features can be in several places."""
    bare = LINE.replace('<LineDesc lineWidth="0.2" lineEnd="ROUND"/>', "").replace(
        "<Line", '<Location x="0" y="0"/><Location x="0" y="3"/><Line', 1
    )
    d = read(on("T", f'<Set net="N"><LineDesc lineWidth="0.3" lineEnd="ROUND"/>{bare}</Set>'))
    assert [(t.width, t.start.y) for t in d.tracks] == [(0.3, -1), (0.3, -4)]


def test_texts_on_copper_are_drawings():
    d = read(on("T", f'<Set net="N" geometryUsage="TEXT">{LINE}</Set>'))
    assert (d.tracks, [(g.kind, g.net) for g in d.graphics]) == ([], [("line", "N")])


def test_xml_namespace_prefixes_and_byte_order_mark():
    text = re.sub(rb"<(/?)([A-Z])", rb"<\1i:\2", ipc(on("T", f'<Set net="N">{LINE}</Set>')))
    text = b"\xef\xbb\xbf" + text.replace(b'revision="C"', b'xmlns:i="http://webstds.ipc.org/2581" revision="B1"')
    d = parse_pcb(text, filename="b.xml")
    assert (d.source.format, d.source.format_version, len(d.tracks)) == ("ipc2581", "B1", 1)
    assert codes(read(root='revision="D"')) == {"unknown_revision"}


def test_kicad_9_slots():
    """KiCad 9 writes a slot as large as its pad. Its size isn't known then."""
    step = '<Component refDes="J1" packageRef="P" layerRef="T"><Location x="3" y="3"/></Component>'
    land = ('<Set net="N"><Pad><Location x="3" y="3"/><Oval width="2" height="1"/>'
            '<PinRef componentRef="J1" pin="1"/></Pad></Set>')  # fmt: skip
    slot = ('<Set net="N"><SlotCavity platingStatus="PLATED"><Location x="3" y="3"/><Oval width="2" height="1"/>'
            "</SlotCavity></Set>")  # fmt: skip
    features = on("T", land) + on("B", land) + on("D", slot)
    kicad, other = (read(features, step=step, software=s) for s in ("KiCad", "Other"))
    assert (kicad.components[0].pads[0].drill, codes(kicad)) == (None, {"slot_size"})
    assert (other.components[0].pads[0].drill.slot_length, codes(other)) == (1, set())


@pytest.mark.parametrize(
    ("shape", "why"),
    [
        ('<StandardPrimitiveRef id="GONE"/>', "'GONE' isn't in the file"),
        ('<UserPrimitiveRef id="A"/>', "in a circle"),
        ('<Circle diameter="nan"/>', "'diameter' is 'nan'"),
        ('<RectCenter width="1" height="-1"/>', "no size"),
        ('<Line startX="1e99" startY="0" endX="1" endY="1"/>', "'startX' is '1e99'"),
        (
            '<Contour><Polygon><PolyBegin x="0" y="0"/><PolyStepSegment x="1" y="0"/></Polygon></Contour>',
            "three corners",
        ),
        ('<Contour><Polygon><PolyBegin x="0" y="0"/><PolyStepSegment x="1"/></Polygon></Contour>', "no 'y'"),
        ("<Sparkle/>", "'Sparkle'"),
    ],
)
def test_broken_objects_are_left_out_and_named(shape, why):
    around = '<EntryUser id="A"><UserPrimitiveRef id="A"/></EntryUser>'
    d = read(
        on("T", f'<Set net="N"><Features><Location x="0" y="0"/>{shape}</Features>{LINE}</Set>'),
        content=f'<DictionaryUser units="MILLIMETER">{around}</DictionaryUser>',
    )
    assert (len(d.tracks), d.zones, d.graphics) == (1, [], [])
    assert [w.code for w in d.warnings] == ["invalid_object"] and why in d.warnings[0].message


def test_pads_of_no_part_and_of_no_shape():
    step = '<Component refDes="U1" packageRef="P" layerRef="T"><Location x="3" y="3"/></Component>'
    d = read(
        on("T", '<Set><Pad><Circle diameter="1"/><PinRef componentRef="U9" pin="1"/></Pad><Pad/></Set>'), step=step
    )
    assert codes(d) == {"unknown_part", "invalid_object"}
    assert [g.kind for g in d.graphics] == ["circle"]


# -------------------------------------------------------------------------- rejected


@pytest.mark.parametrize(
    ("data", "match"),
    [
        (b"<IPC-2581 revision='C'><Content>", "Malformed IPC-2581 file: line 1"),
        (b"<other><IPC-2581 revision='C'/></other>", "top-level element"),
        (b"<IPC-2581 revision='C'><Content><FunctionMode mode='BOM'/></Content></IPC-2581>", "holds only a parts list"),
        (
            b"<IPC-2581 revision='C'><Content><FunctionMode mode='STACKUP'/></Content></IPC-2581>",
            "holds only a stackup",
        ),
        (b"<IPC-2581 revision='C'></IPC-2581>", "holds no board"),
        # Allegro's stackup has a step and all the layers, so it is the mode that says it.
        (ipc(on("T", lands((1, 1))), mode="STACKUP"), "holds only a stackup"),
        (re.sub(rb"<Profile>.*</Profile>", b"", ipc(on("T"))), "holds only layers"),
        (b"<IPC-2581 revision='C'><Ecad><CadData><Step name='A'/></CadData></Ecad></IPC-2581>", "no copper layers"),
        (b"<IPC-2581>" + b"<a>" * 100_000, "nested too deeply"),
        (b"<!DOCTYPE a [<!ENTITY a 'aaaa'>]><IPC-2581>&a;</IPC-2581>", "entity declarations"),
        (b"<!DOCTYPE a [<!ENTITY x SYSTEM 'file:///etc/passwd'>]><IPC-2581>&x;</IPC-2581>", "entity declarations"),
    ],
)
def test_files_that_are_refused(data, match):
    with pytest.raises(UnsupportedFormatError, match=match):
        parse_pcb(data, filename="b.xml")


def test_other_xml_files_are_not_this_format():
    assert not IPC2581Adapter().sniff(b"<?xml version='1.0'?><svg/>")
    assert not IPC2581Adapter().sniff(b"IPC-2581 is a format")
