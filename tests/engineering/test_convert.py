"""Boards of other tools as new KiCad boards: that nothing moves or gets lost silently, and that the writer is right.

What KiCad itself makes of them is compared by ``scripts/kicad_convert.py``. Expected values are worked out from the
hand-written boards ``via_reference_v9.brd`` and ``via_reference_c.xml``, and from small files made for one question.
"""

from __future__ import annotations

import io
import json
import uuid
import zipfile
from pathlib import Path

import pytest
from via_opt import export
from via_opt.export import ConversionResult, ExportVerificationError, compare, convert_board

from tests.engineering.ipc2581_file import LINE, hole, ipc, lands, on
from tests.engineering.kicad_reading import compare as differences
from via_pcb import PCBDesign, UnsupportedFormatError, parse_pcb
from via_pcb.kicad_write import write_board
from via_pcb.models import Component, Point
from via_pcb.project import parse_project

HERE = Path(__file__).parent
FIXTURES = HERE / "fixtures"
EAGLE, IPC = FIXTURES / "via_reference_v9.brd", FIXTURES / "via_reference_c.xml"
FOREIGN = [EAGLE, IPC, FIXTURES / "altium/LDO-PCB.cvg", *sorted((FIXTURES / "kicad_ipc2581").glob("*.xml")),
           HERE / "real/adafruit_aht20.brd"]  # fmt: skip
KICAD = [*sorted(FIXTURES.glob("*.kicad_pcb")), *sorted((HERE / "real").glob("*.kicad_pcb"))]


def convert(data: bytes, name: str = "b.xml") -> tuple[PCBDesign, ConversionResult]:
    done = convert_board(data, name)
    read = parse_project if done.filename.endswith(".zip") else parse_pcb
    return read(done.data, filename=done.filename), done


def codes(done: ConversionResult) -> set[str]:
    return {n.code for n in done.notes}


def part(d: PCBDesign, reference: str) -> Component:
    return next(c for c in d.components if c.reference == reference)


def facts(c: Component) -> list[tuple[object, ...]]:
    return [
        (p.number, p.type, p.shape, xy(p.position), p.rotation, xy(p.size), p.net, set(p.layers), p.solder_mask_margin)
        for p in c.pads
    ]


def xy(p: Point) -> tuple[float, float]:
    return (p.x, p.y)


# --------------------------------------------------------------------- the writer


@pytest.mark.parametrize("path", KICAD, ids=lambda p: p.name)
def test_a_kicad_board_that_is_written_anew_is_the_same(path):
    """The writer against VIA's reading of real boards: parts, pads, tracks, vias, zones with their copper, drawings,
    texts, layers and stackup. ``compare`` is what also verifies every edit of a KiCad board."""
    d = parse_pcb(path)
    if (d.source.format_version or "") < "20211014":
        for la, name in zip([la for la in d.layers if la.kind == "copper"], ("F.Cu", "B.Cu"), strict=True):
            if la.name != name:
                pytest.skip("KiCad 5 let people rename copper layers, which KiCad 8 doesn't")
    own = [g for g in d.outline.graphics if g.id]
    pads = [p for c in d.components for p in c.pads]
    for o in (*d.components, *pads, *d.tracks, *d.vias, *d.zones, *d.graphics, *own, *d.texts):
        o.uuid = o.id = str(uuid.uuid5(uuid.NAMESPACE_OID, o.id))
    for shape in (*d.graphics, *d.outline.graphics, *(g for c in d.components for g in c.graphics), *d.zones):
        shape.arcs = False  # rounded edges of polygons are short lines in the model
    for z in d.zones:  # the writer says what a file may leave to KiCad
        z.clearance, z.min_thickness = z.clearance or 0.0, z.min_thickness or 0.25
        if not z.keepout:
            z.thermal_gap, z.thermal_bridge = z.thermal_gap or 0.5, z.thermal_bridge or 0.5
    for p in pads:  # drawn as the rectangle around them
        p.shape = "rect" if p.shape in {"trapezoid", "chamfered_rect"} else p.shape
    assert compare(d, parse_pcb(write_board(d), filename="b.kicad_pcb")) == []


@pytest.mark.parametrize("path", FOREIGN, ids=lambda p: p.name)
def test_boards_convert_and_always_in_the_same_way(path):
    if not path.exists():
        pytest.skip(f"{path.name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    data = path.read_bytes()
    before = parse_pcb(path)
    after, done = convert(data, path.name)  # which reads the result and compares it with what was meant
    assert convert_board(data, path.name).data == done.data
    # Nothing moved, on any of them.
    where = [(c.reference, xy(c.position), c.rotation, c.side) for c in before.components]
    assert [(c.reference, xy(c.position), c.rotation, c.side) for c in after.components] == where
    assert [(t.layer, t.net, xy(t.start), xy(t.end), t.width) for t in after.tracks] == [
        (t.layer, t.net, xy(t.start), xy(t.end), t.width) for t in before.tracks]  # fmt: skip
    assert [(xy(v.position), v.net, v.drill, v.diameter) for v in after.vias] == [
        (xy(v.position), v.net, v.drill, v.diameter) for v in before.vias]  # fmt: skip
    assert (after.outline.bbox, after.outline.closed) == (before.outline.bbox, before.outline.closed)
    assert {n.name for n in after.nets} == {n.name for n in before.nets}
    assert after.source.format == "kicad"
    assert {w.code for w in after.warnings} <= {w.code for w in before.warnings} & {"open_outline", "missing_outline"}


def test_a_file_that_is_not_what_was_meant_is_never_handed_out(monkeypatch):
    def careless(done, name):
        done.design.tracks[0].width += 0.1
        out = files(done, name)
        done.design.tracks[0].width -= 0.1
        return out

    files = export.kicad_files
    monkeypatch.setattr(export, "kicad_files", careless)
    with pytest.raises(ExportVerificationError, match=r"track .* differs"):
        convert_board(EAGLE.read_bytes(), EAGLE.name)


# -------------------------------------------------------------------------- EAGLE


@pytest.fixture(scope="module")
def eagle() -> tuple[PCBDesign, ConversionResult]:
    return convert(EAGLE.read_bytes(), EAGLE.name)


def test_eagle_becomes_a_project_with_its_rules(eagle):
    d, done = eagle
    assert (done.filename, done.fill, done.rules) == ("via_reference_v9.zip", "yes", "project")
    names = zipfile.ZipFile(io.BytesIO(done.data)).namelist()
    assert names == [f"via_reference_v9/via_reference_v9.{e}" for e in ("kicad_pcb", "kicad_pro", "kicad_dru")]
    r = d.constraints.rules
    # 6 mil, 6 mil, 0.15 mm, 300 mic, 0.01 inch and 0.5 mm in the file.
    assert (r.min_clearance, r.min_track_width, r.min_via_annular_width) == (0.1524, 0.1524, 0.15)
    assert (r.min_through_hole_diameter, r.min_hole_to_hole, r.min_copper_edge_clearance) == (0.3, 0.254, 0.5)
    # A rule that EAGLE doesn't have mustn't come from KiCad's defaults.
    assert (r.min_via_diameter, r.min_hole_clearance, r.allow_blind_buried_vias) == (0, 0, False)
    default, power = d.constraints.net_classes
    assert (default.name, default.clearance, default.track_width, default.via_drill, default.via_diameter) == (
        "Default", 0.15, 0.1524, 0.3, 0.6)  # fmt: skip
    assert (power.name, power.clearance, power.track_width, power.via_drill, power.nets) == (
        "power", 0.25, 0.5, 0.4, ["VCC"])  # fmt: skip
    # What EAGLE takes for the least, KiCad takes for the usual. The least is a rule of its own.
    assert [(c.name, c.condition, c.constraints[0].kind, c.constraints[0].min) for c in d.constraints.custom_rules] == [
        ("power: track width", "A.NetClass == 'power'", "track_width", 0.5),
        ("power: via drill", "A.Type == 'Via' && A.NetClass == 'power'", "hole_size", 0.4),
    ]


def test_eagle_layers_and_drawings(eagle):
    d, _ = eagle
    layers = {la.name: (la.index, la.user_name) for la in d.layers}
    assert (layers["F.Cu"], layers["B.Cu"], layers["F.SilkS"]) == ((0, "Top"), (31, "Bottom"), (37, "F.Silkscreen"))
    assert (layers["User.1"], layers["User.2"]) == ((50, "Milling"), (51, "Notes"))
    before = parse_pcb(EAGLE)
    now = {"Milling": "User.1", "Notes": "User.2"}
    drawings = [(g.kind, now.get(g.layer, g.layer), g.filled) for g in before.graphics]
    assert [(g.kind, g.layer, g.filled) for g in d.graphics] == drawings
    assert [(t.text, t.layer, xy(t.position), t.rotation, t.mirrored) for t in d.texts] == [
        (t.text, t.layer, xy(t.position), t.rotation, t.mirrored) for t in before.texts]  # fmt: skip


def test_eagle_pads_and_zones(eagle):
    d, _ = eagle
    before = parse_pcb(EAGLE)
    for old, new in zip(before.components, d.components, strict=True):
        assert facts(new) == facts(old)
    poured, hatched = (z for z in d.zones if not z.keepout)
    assert (poured.net, poured.layers, poured.clearance, poured.min_thickness, poured.priority) == (
        "GND", ["B.Cu"], 0.4, 0.3, 5)  # fmt: skip
    assert (poured.pad_connection, poured.thermal_gap, poured.thermal_bridge, poured.filled) == (
        "thermal", 0.254, 0.3, False)  # fmt: skip
    assert (hatched.hatched, hatched.pad_connection, hatched.islands) == (True, "solid", "never")
    assert [z.name for z in d.zones if z.keepout] == [z.name for z in before.zones if z.keepout]


def test_areas_of_a_part_leave_its_own_pads_alone(eagle):
    """In EAGLE they keep other copper away. KiCad would call the part's own pads errors."""
    areas = [z for z in eagle[0].zones if z.keepout and z.name.endswith("tRestrict") and " " in z.name]
    ring = [(p.x, p.y) for p in areas[0].outline]
    owner = part(eagle[0], areas[0].name.split()[0])
    inside = any(export.geo.inside(xy(p.position), ring) for p in owner.pads)
    assert areas[0].keepout_rules.pads is inside and areas[0].keepout_rules.tracks is False


def test_eagle_says_what_is_lost(eagle):
    _, done = eagle
    assert codes(done) == {
        "fonts", "hatched", "least_widths", "part_names", "polygon_edges", "not_shown", "clearance_matrix",
        "class_clearances",
    }  # fmt: skip
    said = {n.code: n.message for n in done.notes}
    assert said["not_shown"] == "Not in the KiCad board, because VIA doesn't read it: 1 dimension."


def test_kicad_imports_the_same_eagle_board(eagle):
    """VIA's conversion against KiCad 10's own import. What is different is also different in the reading: see
    ``test_eagle.test_kicad_reads_the_same``, and an octagon is one here."""
    theirs = parse_pcb(FIXTURES / "kicad10/via_reference_v9.kicad_pcb")
    ours = parse_pcb(EAGLE)
    assert set(differences(eagle[0], theirs)) == set(differences(ours, theirs))


# ----------------------------------------------------------------------- IPC-2581


@pytest.fixture(scope="module")
def reference() -> tuple[PCBDesign, ConversionResult]:
    return convert(IPC.read_bytes(), IPC.name)


def test_ipc_2581_has_no_rules_and_nobody_makes_some_up(reference):
    d, done = reference
    assert (done.filename, done.fill, done.rules) == ("via_reference_c.kicad_pcb", "no", "defaults")
    assert d.constraints.rules is None and d.constraints.net_classes == []
    assert {"no_rules", "poured_copper", "empty_zones", "pad_corners", "panel", "not_shown"} <= codes(done)


def test_ipc_2581_layers_and_stackup(reference):
    d, _ = reference
    assert [(la.name, la.index, la.source_type, la.user_name) for la in d.layers if la.kind == "copper"] == [
        ("F.Cu", 0, "signal", "TOP"), ("In1.Cu", 1, "power", "GND"), ("In2.Cu", 2, "power", "PWR"),
        ("B.Cu", 31, "signal", "BOTTOM")]  # fmt: skip
    assert [(la.name, la.type, la.thickness) for la in d.stackup.layers] == [
        ("F.Cu", "copper", 0.035), ("dielectric 1", "core", 0.2), ("In1.Cu", "copper", 0.035),
        ("dielectric 2", "prepreg", 1.06), ("In2.Cu", "copper", 0.035), ("dielectric 3", "core", 0.2),
        ("B.Cu", "copper", 0.035)]  # fmt: skip
    assert (d.stackup.layers[1].material, d.stackup.layers[1].epsilon_r) == ("FR408", 3.7)
    assert d.constraints.board_thickness == 1.6


def test_a_pad_of_any_shape_keeps_its_copper(reference):
    """U1.3 is an L. It was a drawing on the board, and is part of the pad now, so it moves with the part."""
    d, done = reference
    three = next(p for p in part(d, "U1").pads if p.number == "3")
    assert (three.shape, three.layers) == ("custom", ["B.Cu"])
    assert not [g for g in d.graphics if g.layer == "B.Cu" and g.kind == "polygon"]
    # In the pad's own frame: the corners of the file, (-1, -1) to (1, 1) without the quarter at (1, 1), around the
    # middle of the largest square in it, turned and mirrored like the pad.
    text = done.data.decode()
    points = text[text.index("(primitives") :].split("(width")[0]
    corners = {tuple(float(v) for v in p.split(")")[0].split()) for p in points.split("(xy ")[1:]}
    assert len(corners) == 6
    xs, ys = sorted({round(x, 3) for x, _ in corners}), sorted({round(y, 3) for _, y in corners})
    assert (xs[-1] - xs[0], ys[-1] - ys[0]) == pytest.approx((2, 2))


def test_planes_and_poured_copper(reference):
    d, _ = reference
    zones = {(z.net, z.layers[0]): z for z in d.zones}
    # Poured, with a cut-out of 2 x 2 mm around the via at (40, 10), which isn't one that somebody drew.
    ground = zones["GND", "In1.Cu"]
    assert (ground.filled, ground.holes, ground.pad_connection, ground.islands) == (True, [], "solid", "never")
    assert ground.fills == next(z for z in parse_pcb(IPC).zones if z.layers == ["In1.Cu"]).fills
    # A plane drawn as a negative is a zone all over the board, for KiCad to fill.
    plane = zones["VCC", "In2.Cu"]
    assert (plane.filled, plane.pad_connection, plane.area) == (False, "thermal", pytest.approx(60 * 40, rel=0.01))
    # Pins whose ring is only missing on the plane go through every layer.
    one = next(p for p in part(d, "J1").pads if p.number == "1")
    assert {"F.Cu", "In1.Cu", "In2.Cu", "B.Cu"} <= set(one.layers)


# ------------------------------------------------------------------ one question each

MIDDLE = "".join(f'<Layer name="{n}" layerFunction="SIGNAL" side="INTERNAL"/>' for n in ("M", "M2"))
PIN = '<PinRef componentRef="J1" pin="1"/>'
STEP = '<Component refDes="J1" packageRef="P" layerRef="T"><Location x="3" y="3"/></Component>'


def test_a_pad_with_other_shapes_on_some_layers():
    """A pin with a round pad, a square one on the front and a rounded one on the back: three pads with its number."""
    square = lands((3, 3), pin=PIN).replace('<Circle diameter="1"/>', '<RectCenter width="2" height="1.8"/>')
    curve = '<PolyStepCurve x="{}" y="{}" centerX="{}" centerY="0" clockwise="false"/>'
    sides = f'{curve.format(1, 1, 0)}<PolyStepSegment x="-1" y="1"/>{curve.format(-1, -1, 0)}'
    start = '<PolyBegin x="-1" y="-1"/><PolyStepSegment x="1" y="-1"/>'
    barrel = f"<Contour><Polygon>{start}{sides}</Polygon></Contour>"
    back = lands((3, 3), pin=PIN).replace('<Circle diameter="1"/>', barrel)
    inner = on("M", lands((3, 3), pin=PIN)) + on("M2", lands((3, 3), pin=PIN))
    d, done = convert(
        ipc(on("T", square) + inner + on("B", back) + on("D", hole(3, 3, 0.6, "PLATED")), step=STEP, layers=MIDDLE)
    )
    pads = part(d, "J1").pads
    assert [(p.number, p.type, p.shape, p.net, xy(p.position)) for p in pads] == [
        ("1", "through_hole", "circle", "N", (3, -3)), ("1", "smd", "rect", "N", (3, -3)),
        ("1", "smd", "custom", "N", (3, -3))]  # fmt: skip
    assert [set(p.layers) for p in pads] == [{"F.Cu", "In1.Cu", "In2.Cu", "B.Cu"}, {"F.Cu"}, {"B.Cu"}]
    assert (pads[0].size.x, xy(pads[1].size), pads[0].drill.diameter) == (1, (2, 1.8), 0.6)
    assert next(n.message for n in done.notes if n.code == "several_pads").startswith("1 pad with another shape")
    assert not d.graphics


def test_copper_around_an_unplated_hole_stays_a_drawing():
    d, _ = convert(ipc(on("T", lands((3, 3), net="")) + on("D", hole(3, 3, 3, "NONPLATED", net=""))))
    assert [p.type for p in part(d, "HOLE1").pads] == ["npth"] and [g.kind for g in d.graphics] == ["circle"]


def test_a_ring_that_is_missing_on_a_layer():
    """KiCad gives a hole a ring on every layer unless told otherwise, and a ring can touch what runs past the hole."""
    pin = lands((3, 3), pin=PIN)
    other = lands((6, 6), pin=PIN.replace('"1"', '"2"'))
    features = on("T", pin, other) + on("M", other) + on("M2", other) + on("B", pin, other)
    drilled = on("D", hole(3, 3, 0.6, "PLATED"), hole(6, 6, 0.6, "PLATED"))
    d, done = convert(ipc(features + drilled, step=STEP, layers=MIDDLE))
    one, two = part(d, "J1").pads
    assert (set(one.layers), set(two.layers)) == ({"F.Cu", "B.Cu"}, {"F.Cu", "In1.Cu", "In2.Cu", "B.Cu"})
    assert done.data.decode().count("(remove_unused_layers yes)") == 1


SQUARE = '<PolyBegin x="{0}" y="{0}"/>' + "".join(
    f'<PolyStepSegment x="{{{x}}}" y="{{{y}}}"/>' for x, y in ((1, 0), (1, 1), (0, 1))
)


def pour(net: str, low: float, high: float, *cutouts: tuple[float, float]) -> str:
    holes = "".join(f"<Cutout>{SQUARE.format(a, b)}</Cutout>" for a, b in cutouts)
    area = f"<Contour><Polygon>{SQUARE.format(low, high)}</Polygon>{holes}</Contour>"
    return f'<Set net="{net}"><Features>{area}</Features></Set>'


def test_openings_in_poured_copper():
    """KiCad makes clearances and thermal reliefs anew. An opening with nothing in it was drawn on purpose."""
    # Around a via of another net, next to a pad of the zone's own, and one with nothing in or near it.
    copper = pour("N", 0.5, 8.5, (1, 2), (5.6, 5.9), (6.5, 8))
    vias = lands((1.5, 1.5), net="M", d=0.4) + lands((5.2, 5.2), d=0.6)
    d, _ = convert(
        ipc(on("T", copper, vias) + on("B", vias) + on("D", hole(1.5, 1.5, 0.2, net="M"), hole(5.2, 5.2, 0.2)))
    )
    (zone,) = d.zones
    assert zone.pad_connection == "thermal"
    assert [sorted(xy(p) for p in ring) for ring in zone.holes] == [[(6.5, -8), (6.5, -6.5), (8, -8), (8, -6.5)]]
    # The copper itself is as it was, with every opening.
    assert len(zone.fills) == 1 and len(zone.fills[0].corners()) > 16


def test_a_zone_inside_another_one_comes_first():
    d, _ = convert(ipc(on("T", pour("N", 0.5, 8.5, (3, 6)), pour("M", 3.5, 5.5))))
    assert {z.net: z.priority or 0 for z in d.zones} == {"N": 0, "M": 1}


def test_a_plane_that_is_split_gets_no_copper():
    """Its nets are known and its split isn't. Zones on top of each other would join what must stay apart."""
    plane = '<Layer name="P" layerFunction="PLANE" side="INTERNAL" polarity="NEGATIVE"/>'
    joined = (
        '<Set net="{}" geometryUsage="THERMAL_RELIEF"><Pad><Location x="{}" y="3"/><Circle diameter="1"/></Pad></Set>'
    )
    one = ipc(on("P", joined.format("N", 2)), layers=plane)
    two = ipc(on("P", joined.format("N", 2), joined.format("M", 6)), layers=plane)
    d, done = convert(one)
    assert [(z.net, z.layers) for z in d.zones] == [("N", ["In1.Cu"])] and "split_plane" not in codes(done)
    d, done = convert(two)
    assert d.zones == [] and "The plane P is split between M, N" in next(
        n.message for n in done.notes if n.code == "split_plane"
    )
    # Three copper layers aren't a KiCad board.
    assert [la.name for la in d.layers if la.kind == "copper"] == ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]
    assert "empty_layer" in codes(done)


def test_more_layers_than_kicad_has_places_for():
    names = [f"L{i}" for i in range(11)]
    layers = "".join(f'<Layer name="{n}" layerFunction="DOCUMENT" side="NONE"/>' for n in names)
    d, done = convert(ipc("".join(on(n, f"<Set>{LINE}</Set>") for n in names), layers=layers))
    assert [g.layer for g in d.graphics] == [*(f"User.{i}" for i in range(1, 10)), "Cmts.User", "Cmts.User"]
    assert "What was on L9, L10 is on Cmts.User." in next(n.message for n in done.notes if n.code == "merged_layers")
    many = "".join(f'<Layer name="C{i}" layerFunction="SIGNAL" side="INTERNAL"/>' for i in range(31))
    with pytest.raises(UnsupportedFormatError, match="33 copper layers"):
        convert(ipc(on("T", lands((2, 2))), layers=many))


def test_an_attribute_that_is_called_like_the_part_itself():
    step = STEP.replace(
        "</Component>", '<NonstandardAttribute name="Reference" value="other" type="STRING"/></Component>'
    )
    d, _ = convert(ipc(step=step))
    assert (d.components[0].reference, d.components[0].properties) == ("J1", {"Reference (attribute)": "other"})


def test_names_that_kicad_would_change():
    step = STEP.replace('packageRef="P"', 'packageRef="SOT:23&lt;5&gt;"').replace('refDes="J1"', 'refDes="J&quot;1\\"')
    d, _ = convert(ipc(step=step), "a/../b $x.xml")
    assert (d.components[0].reference, d.components[0].footprint) == ('J"1\\', "SOT:23_5_")
    project = zipfile.ZipFile(io.BytesIO(convert(EAGLE.read_bytes(), "über mich: 1.brd")[1].data))
    (settings,) = [n for n in project.namelist() if n.endswith(".kicad_pro")]
    assert settings == "über mich_ 1/über mich_ 1.kicad_pro"
    assert json.loads(project.read(settings))["meta"]["filename"] == "über mich_ 1.kicad_pro"
