"""Editing components in the original KiCad file: move, turn, flip, properties, copies, removal.

Expected values are derived by hand from the geometry:

* turning a part by +90 degrees takes an offset (dx, dy) from its origin to (dy, -dx) (Y points down);
* flipping a part that ends up at 180 degrees minus its angle, as KiCad's Flip does, mirrors it about
  the vertical line through its origin: (x0 + dx, y) goes to (x0 - dx, y).

``scripts/kicad_compare.py`` checks the same operations against KiCad itself, on every board.
"""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path

import pytest
from via_opt.changes import Change, ChangeKind, Target, apply, collapse, resolve, takes_net, without_noops
from via_opt.export import export_changes

from tests.engineering.synthetic import Board
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import Component, PCBDesign, Side
from via_pcb.parser import SExpr, parse_sexpr
from via_pcb.patch import patch_board

HERE = Path(__file__).parent
EVERYTHING = (HERE / "fixtures/via_everything_v9.kicad_pcb").read_bytes()
REFERENCE = (HERE / "fixtures/via_reference_v8.kicad_pcb").read_bytes()
LEGACY = (HERE / "fixtures/via_legacy_v5.kicad_pcb").read_bytes()
MANIFEST = json.loads((HERE / "real_fixtures.json").read_text())
REAL = [fx["file"] for fx in MANIFEST["fixtures"] if fx["file"].endswith(".kicad_pcb")]
NEW_ID = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a01"


def parse(data: bytes) -> PCBDesign:
    return KiCadAdapter().parse(data, filename="board.kicad_pcb")


def part(d: PCBDesign, ref: str) -> Component:
    return next(c for c in d.components if c.reference == ref)


def edit(c: Component, **after) -> Change:
    return change(ChangeKind.EDIT_COMPONENT, c.id, after, label=c.reference)


def change(kind: ChangeKind, tid: str | None, after: dict, target: str = "component", label: str = "") -> Change:
    where = Target(kind=target, id=tid or "", label=label or None)
    return Change(kind=kind, target=where, before={}, after=after, reason="test")


def export(data: bytes, *changes: Change) -> bytes:
    """Patch and verify; every change has to go in."""
    result = export_changes(data, None, list(changes))
    assert result.refused == []
    return result.data


def refusal(data: bytes, *changes: Change) -> str:
    result = patch_board(data, [c.model_dump(mode="json") for c in changes])
    assert result.applied == [] and result.data == data
    return result.refused[0][1]


def footprint(data: bytes, ref: str) -> SExpr:
    for fp in parse_sexpr(data.decode()).children():
        if fp.name in {"footprint", "module"}:
            texts = [n.atoms() for n in fp.children() if n.name in {"property", "fp_text"}]
            if any(a[0].lower() == "reference" and a[1] == ref for a in texts):
                return fp
    raise AssertionError(f"no footprint {ref}")


def text_of(fp: SExpr, name: str) -> SExpr:
    """A field by name, or a drawn text by its content."""
    return next(n for n in fp.children() if n.name in {"property", "fp_text"} and name in n.atoms()[:2])


def placed(node: SExpr) -> list[float]:
    return [float(a) for a in node.child("at").atoms()]  # type: ignore[union-attr]


def justification(node: SExpr) -> set[str]:
    just = node.child("effects").child("justify")  # type: ignore[union-attr]
    return set(just.atoms()) if just is not None else set()


def zone_points(fp: SExpr) -> list[list[tuple[float, float]]]:
    out = []
    for z in fp.children("zone"):
        nodes = [*z.child("polygon").child("pts").children("xy")]  # type: ignore[union-attr]
        for arc in z.child("polygon").child("pts").children("arc"):  # type: ignore[union-attr]
            nodes += arc.children()
        out.append([(float(n.atoms()[0]), float(n.atoms()[1])) for n in nodes])
    return out


# ------------------------------------------------------------------ move and turn


def test_moving_a_part_carries_its_keep_outs_and_glyph_cache():
    d = parse(EVERYTHING)
    u1, j1 = part(d, "U1"), part(d, "J1")
    out = export(EVERYTHING, edit(u1, x=u1.position.x + 10, y=u1.position.y - 5), edit(j1, x=j1.position.x + 1))
    old, new = footprint(EVERYTHING, "U1"), footprint(out, "U1")
    # Keep-outs inside a footprint are stored in board coordinates: every point moves by (10, -5).
    for before, after in zip(zone_points(old), zone_points(new), strict=True):
        assert after == [pytest.approx((x + 10, y - 5)) for x, y in before]
    # Everything stored relative to the footprint is byte for byte the same.
    assert [n for n in old.children() if n.name not in {"at", "zone"}] == [
        n for n in new.children() if n.name not in {"at", "zone"}
    ]
    # J1's reference uses an outline font, whose glyphs KiCad caches in board coordinates.
    cached = [text_of(footprint(b, "J1"), "Reference").child("render_cache") for b in (EVERYTHING, out)]
    first = [[float(v) for v in c.child("polygon").child("pts").child("xy").atoms()] for c in cached]  # type: ignore[union-attr]
    assert first[1] == pytest.approx([first[0][0] + 1, first[0][1]])


def test_a_part_that_draws_board_edge_takes_it_along():
    """A 40 x 30 board from (0, 0), and J1 at (5, 5) whose footprint cuts a slot of 2 x 1 mm around itself."""
    b = Board().footprint("J1", 5, 5, [{}])
    slot = '(fp_rect (start -1 -0.5) (end 1 0.5) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))'
    data = b.text().replace('(property "Reference" "J1"', slot + '\n  (property "Reference" "J1"').encode()
    d = parse(data)
    assert d.outline.area == 40 * 30 - 2 * 1
    # As the API loads it: from JSON, where the outline's drawings are copies of the footprint's.
    loaded = PCBDesign.model_validate_json(d.model_dump_json())
    for ch, max_x, slots in [
        (edit(part(d, "J1"), x=40.0), 41, [(39, 4.5), (41, 5.5)]),
        (edit(part(d, "J1"), x=40.0, rotation=90.0), 40.5, [(39.5, 6), (39.5, 4), (40.5, 4), (40.5, 6)]),
        (change(ChangeKind.REMOVE_COMPONENT, part(d, "J1").id, {}), 40, None),
    ]:
        saved = parse(export(data, ch))
        assert saved.outline.bbox.max_x == max_x
        assert [[(p.x, p.y) for p in g.points] for g in saved.outline.graphics[1:]] == ([slots] if slots else [])
        assert apply(loaded, [ch]).outline == saved.outline


def test_turning_a_part_by_90_degrees():
    d = parse(EVERYTHING)
    u1 = part(d, "U1")
    assert u1.rotation == 30
    out = export(EVERYTHING, edit(u1, rotation=120))
    x0, y0 = u1.position.x, u1.position.y
    for a, b in zip(u1.pads, part(parse(out), "U1").pads, strict=True):
        dx, dy = a.position.x - x0, a.position.y - y0
        assert (b.position.x, b.position.y) == pytest.approx((x0 + dy, y0 - dx), abs=2e-6)
        assert b.rotation == (a.rotation + 90) % 360
    for before, after in zip(zone_points(footprint(EVERYTHING, "U1")), zone_points(footprint(out, "U1")), strict=True):
        assert after == [pytest.approx((x0 + y - y0, y0 - (x - x0)), abs=2e-6) for x, y in before]


def test_text_stays_readable_after_a_turn():
    """KiCad turns text that would read upside down by 180 degrees and swaps its justification."""
    d = parse(EVERYTHING)
    out = footprint(export(EVERYTHING, edit(part(d, "U1"), rotation=90)), "U1")  # 30 -> 90: +60
    # Value: 210 + 60 = 270, upside down -> 90; right/bottom becomes left/top, so it doesn't move.
    assert placed(text_of(out, "Value"))[2] == 90 and justification(text_of(out, "Value")) == {"left", "top"}
    # Reference: 30 + 60 = 90 is fine as it is.
    assert placed(text_of(out, "Reference"))[2] == 90 and justification(text_of(out, "Reference")) == {"left"}
    # FREE isn't kept upright: 250 + 60 = 310, whatever that looks like.
    assert placed(text_of(out, "FREE"))[2] == 310 and justification(text_of(out, "FREE")) == {"left"}
    # The angle of a text box is stored relative to the part, so nothing changes.
    assert next(out.children("fp_text_box")) == next(footprint(EVERYTHING, "U1").children("fp_text_box"))


def test_move_and_turn_kinds_carry_keep_outs_too():
    """The kinds VIA Optimize uses had left keep-outs inside a footprint behind."""
    u1 = part(parse(EVERYTHING), "U1")
    out = export(EVERYTHING, change(ChangeKind.MOVE_COMPONENT, u1.id, {"x": 51.0, "y": 50.0}))
    assert zone_points(footprint(out, "U1"))[0][0] == (53, 46)
    out = export(EVERYTHING, change(ChangeKind.ROTATE_COMPONENT, u1.id, {"rotation": 120.0}))
    assert zone_points(footprint(out, "U1"))[0][0] == pytest.approx((46, 48))  # (2, -4) -> (-4, -2)


# --------------------------------------------------------------------------- flip


def test_flipping_a_part_mirrors_it_about_its_vertical_axis():
    d = parse(EVERYTHING)
    u1 = part(d, "U1")
    out = export(EVERYTHING, edit(u1, side="bottom", rotation=150))  # 180 - 30
    flipped = part(parse(out), "U1")
    assert (flipped.side, flipped.layer, flipped.rotation) == (Side.BOTTOM, "B.Cu", 150)
    for a, b in zip(u1.pads, flipped.pads, strict=True):
        assert (b.position.x, b.position.y) == pytest.approx((100 - a.position.x, a.position.y), abs=2e-6)
        assert b.rotation == (180 - a.rotation) % 360
    old, new = footprint(EVERYTHING, "U1"), footprint(out, "U1")
    for before, after in zip(zone_points(old), zone_points(new), strict=True):
        assert after == [pytest.approx((100 - x, y), abs=2e-6) for x, y in before]
    layers = {p.child("uuid").atoms()[0][-3:]: p.child("layers").atoms() for p in new.children("pad")}  # type: ignore[union-attr]
    assert layers["402"] == ["B.Cu", "B.Mask", "B.Paste"] and layers["406"] == ["F.Cu", "F.Mask", "F.Paste"]
    assert layers["401"] == ["*.Cu", "*.Mask"]
    pads = {p.child("uuid").atoms()[0][-3:]: p for p in new.children("pad")}  # type: ignore[union-attr]
    # Mirrored about the part's own X axis: Y changes sign, top corners become bottom corners.
    assert pads["402"].child("chamfer").atoms() == ["bottom_left", "top_right"]  # type: ignore[union-attr]
    assert pads["401"].child("drill").child("offset").atoms() == ["0.3", "-0.1"]  # type: ignore[union-attr]
    assert pads["403"].child("rect_delta").atoms() == ["0", "-0.4"]  # type: ignore[union-attr]
    first = next(pads["404"].child("primitives").children("gr_poly"))  # type: ignore[union-attr]
    assert [n.atoms() for n in first.child("pts").children("xy")][:2] == [["0.2", "-0.1"], ["1.2", "-0.1"]]  # type: ignore[union-attr]


def test_flipped_text_is_mirrored_and_readable():
    d = parse(EVERYTHING)
    fp = footprint(export(EVERYTHING, edit(part(d, "U1"), side="bottom", rotation=150)), "U1")
    ref = text_of(fp, "Reference")  # own angle 0 -> 150 + 180 - 0 = 330, upside down -> 150, left -> right
    assert ref.child("layer").atoms() == ["B.SilkS"]  # type: ignore[union-attr]
    assert placed(ref) == [-6, 5.999999, 150] and justification(ref) == {"right", "mirror"}
    assert justification(text_of(fp, "MIRRORED")) == {"right"}  # it was mirrored on the front already
    user = text_of(fp, "USER LAYER")  # a user layer has no side: turned, but not mirrored
    assert user.child("layer").atoms() == ["User.1"] and justification(user) == {"top"}  # type: ignore[union-attr]
    assert text_of(fp, "KNOCK").child("layer").atoms() == ["B.SilkS", "knockout"]  # type: ignore[union-attr]


def test_flipping_twice_gives_the_same_part():
    d = parse(EVERYTHING)
    for ref in ("U1", "R1", "J1"):
        c = part(d, ref)
        back = 180 - c.rotation
        once = export(EVERYTHING, edit(c, side="top" if c.side == Side.BOTTOM else "bottom", rotation=back % 360))
        twice = part(parse(export(once, edit(c, side=c.side.value, rotation=c.rotation))), ref)
        assert twice == c


def test_inner_layers_are_counted_from_the_other_side():
    """On a four-layer board the layer below the top is the one above the bottom for a flipped part.
    KiCad 8 does this; KiCad 9.0's editor leaves inner layers alone, so its result differs here."""
    board = EVERYTHING.replace(b'(layers "F.Cu" "In1.Cu" "In2.Cu")', b'(layers "F.Cu" "In1.Cu")')
    out = export(board, edit(part(parse(board), "U1"), side="bottom", rotation=150))
    assert [z.child("layers").atoms() for z in footprint(out, "U1").children("zone") if z.child("layers")] == [  # type: ignore[union-attr]
        ["B.Cu", "In2.Cu"]
    ]


def test_kicad5_renamed_copper_layers_are_swapped_by_the_layer_table():
    board = LEGACY.replace(b"F.Cu", b"top_layer").replace(b"B.Cu", b"bottom_layer")
    c = next(c for c in parse(board).components if c.side == Side.TOP)
    fp = footprint(export(board, edit(c, side="bottom", rotation=(180 - c.rotation) % 360)), c.reference)
    assert fp.child("layer").atoms() == ["bottom_layer"]  # type: ignore[union-attr]


def test_what_cannot_be_carried_along_is_refused():
    u1 = part(parse(EVERYTHING), "U1")
    for node, name in ((b"(dimension (type aligned))", "dimension"), (b"(image (at 1 2))", "image")):
        board = EVERYTHING.replace(b"\t\t(attr smd exclude_from_bom)", b"\t\t(attr smd exclude_from_bom)\n\t\t" + node)
        reason = refusal(board, edit(u1, x=51.0))
        assert reason == f"U1: it contains a {name}, which VIA can't carry along"
        assert export(board, edit(u1, value="fine")).count(node) == 1  # a new value doesn't touch it
    layered = EVERYTHING.replace(
        b"(roundrect_rratio 0.2)", b"(roundrect_rratio 0.2)\n\t\t\t(padstack (mode front_inner_back))"
    )
    assert "different shape per layer" in refusal(layered, edit(u1, side="bottom"))
    export(layered, edit(u1, rotation=75))
    sided = EVERYTHING.replace(b'"User.1" user', b'"User.1" front')
    assert "User.1" in patch_board(sided, [edit(u1, side="bottom").model_dump()]).refused[0][1]


# --------------------------------------------------------------------- properties


def test_reference_value_and_fields():
    d = parse(EVERYTHING)
    out = export(
        EVERYTHING,
        edit(
            part(d, "U1"),
            reference="U7",
            value='4.7k "1%" \\ µ',
            properties={"MPN": "XYZ-9", "Supplier": "Nobody", "Datasheet": None},
        ),
        edit(part(d, "R1"), properties={"Note": "back side"}),
    )
    u7, r1 = part(parse(out), "U7"), part(parse(out), "R1")
    assert u7.value == '4.7k "1%" \\ µ' and u7.properties == {"MPN": "XYZ-9", "Supplier": "Nobody"}
    assert r1.properties == {"Note": "back side"}
    # KiCad 8+ always writes its standard fields, so a cleared one stays, empty.
    assert text_of(footprint(out, "U7"), "Datasheet").atoms()[1] == ""
    note = text_of(footprint(out, "R1"), "Note")  # new fields are hidden and belong to the part's side
    assert note.child("layer").atoms() == ["B.Fab"] and note.child("hide").atoms() == ["yes"]  # type: ignore[union-attr]
    assert justification(note) == {"mirror"} and placed(note) == [0, 0, 314.5]
    gone = export(out, edit(u7, properties={"Supplier": None, "MPN": ""}))
    assert part(parse(gone), "U7").properties == {} and b"Supplier" not in gone


def test_fields_the_schematic_owns_are_left_alone():
    u1 = part(parse(EVERYTHING), "U1")
    for name in ("Reference", "Footprint", "Sheetfile", "ki_fp_filters"):
        assert "belongs to the schematic" in refusal(EVERYTHING, edit(u1, properties={name: "x"}))


def test_kicad5_boards_cannot_hold_fields_or_flags():
    c = parse(LEGACY).components[0]
    assert "KiCad 5" in refusal(LEGACY, edit(c, properties={"MPN": "1"}))
    assert "KiCad 6" in refusal(LEGACY, edit(c, flags={"exclude_from_bom": True}))
    out = part(parse(export(LEGACY, edit(c, reference="X9", value="new value"))), "X9")
    assert out.value == "new value"


def test_flags_and_lock():
    d = parse(EVERYTHING)
    out = export(
        EVERYTHING,
        edit(part(d, "U1"), flags={"dnp": True, "exclude_from_bom": False}, locked=True),
        edit(part(d, "J1"), flags={"exclude_from_pos_files": False}, locked=False),
    )
    u1, j1 = part(parse(out), "U1"), part(parse(out), "J1")
    assert u1.attributes == ["smd", "dnp"] and u1.locked
    assert j1.attributes == ["through_hole", "allow_missing_courtyard", "dnp"] and not j1.locked
    assert '\t(footprint "via_test:everything"\n\t\t(locked yes)\n\t\t(layer' in out.decode()
    # Undoing it gives the original file back, byte for byte.
    assert export(out, edit(u1, flags={"dnp": False}, locked=False), edit(j1, locked=True)).count(b"(locked yes)") == 1
    # Older files say it differently, and have no "dnp".
    old = REFERENCE.replace(b"20240108", b"20221018")
    c = parse(old).components[0]
    assert re.search(rb'\(footprint "[^"]+" locked\s', export(old, edit(c, locked=True)))
    assert "KiCad 8" in refusal(old, edit(c, flags={"dnp": True}))


def test_pad_nets():
    d = parse(EVERYTHING)
    u1, r1 = part(d, "U1"), part(d, "R1")
    out = export(EVERYTHING, edit(u1, pad_nets={"1": None, "7": 'SIG "A"'}), edit(r1, pad_nets={"1": "VCC"}))
    assert [p.net for p in part(parse(out), "U1").pads] == [
        None,
        None,
        "GND",
        "VCC",
        'SIG "A"',
        "GND",
        "VCC",
        'SIG "A"',
    ]
    assert [p.net for p in part(parse(out), "R1").pads] == ["GND", "VCC"]
    assert b'(net 2 "VCC")' in out and part(parse(export(out, edit(r1, pad_nets={"1": None}))), "R1") == r1
    assert "no net called" in refusal(EVERYTHING, edit(u1, pad_nets={"0": "NOPE"}))
    assert "no pad 99" in refusal(EVERYTHING, edit(u1, pad_nets={"99": "GND"}))


# ----------------------------------------------------------------- copy and remove


def new_part(base: Component, ref: str, tid: str = NEW_ID, **after) -> Change:
    state = {"copy_of": base.id, "x": 70.0, "y": 40.0, "rotation": 0.0, "side": "top", "reference": ref, **after}
    return change(ChangeKind.ADD_COMPONENT, tid, state, label=ref)


def ids(node: SExpr) -> list[str]:
    own = [n.atoms()[0] for n in node.children() if n.name in {"uuid", "tstamp"}]
    return own + [i for n in node.children() for i in ids(n)]


def test_adding_a_copy_of_a_footprint():
    d = parse(EVERYTHING)
    out = export(EVERYTHING, new_part(part(d, "U1"), "U2", pad_nets={"1": None}))
    after = parse(out)
    u2 = part(after, "U2")
    assert len(after.components) == 4 and after.components[-1] is u2 and u2.id == NEW_ID
    assert (u2.position.x, u2.position.y, u2.rotation, u2.value) == (70, 40, 0, 'EVERY "THING"')
    assert [p.net for p in u2.pads] == [None, None, "GND", "VCC", 'SIG "A"', "GND", "VCC", None]
    fp = footprint(out, "U2")
    # It isn't the schematic's U1: no link to its symbol. And nothing on the board shares an identifier.
    assert not [n for n in fp.children() if n.name in {"path", "sheetname", "sheetfile"}]
    everything = ids(parse_sexpr(out.decode()))
    assert len(everything) == len(set(everything))
    members = next(fp.children("group")).child("members").atoms()  # type: ignore[union-attr]
    assert len(members) == 2 and set(members) <= set(ids(fp))
    # The rest of the file is the original, untouched.
    s, e = out.rindex(b'\t(footprint "via_test:everything"'), out.index(b"\n\t(gr_rect") + 1
    assert out[:s] + out[e:] == EVERYTHING
    assert export(EVERYTHING, new_part(part(d, "U1"), "U2", pad_nets={"1": None})) == out  # same request, same file


def test_a_copy_starts_from_the_original_even_when_that_changes_or_goes():
    d = parse(EVERYTHING)
    r1 = part(d, "R1")
    gone = change(ChangeKind.REMOVE_COMPONENT, r1.id, {}, label="R1")
    out = parse(export(EVERYTHING, edit(part(d, "U1"), x=1.0), new_part(r1, "R2", side="bottom", rotation=90.0), gone))
    assert [c.reference for c in out.components] == ["U1", "J1", "R2"]
    # R1's pads sit 0.8 mm left and right of its centre; at 90 degrees that is below and above it.
    r2 = part(out, "R2")
    for p, y in zip(r2.pads, (40.8, 39.2), strict=True):
        assert (p.position.x, p.position.y) == pytest.approx((70, y), abs=2e-6)
    assert [p.net for p in r2.pads] == ["GND", None] and r2.side == Side.BOTTOM


def test_removing_a_part():
    d = parse(EVERYTHING)
    out = export(EVERYTHING, change(ChangeKind.REMOVE_COMPONENT, part(d, "R1").id, {}, label="R1"))
    assert [c.reference for c in parse(out).components] == ["U1", "J1"]
    text = EVERYTHING.decode()
    s, e = text.index('\t(footprint "via_test:simple"'), text.index("\n\t(gr_rect") + 1
    expected = text[:s] + text[e:]
    # The board's group "Pair" held R1 and J1; now it holds J1.
    r1, j1 = "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"
    assert out.decode() == expected.replace(f'(members "{r1}" "{j1}")', f'(members "{j1}")')


def test_kicad5_copies_get_short_timestamps():
    c = parse(LEGACY).components[0]
    text = LEGACY.replace(b"(layer F.Cu)", b"(layer F.Cu) (tedit 5A1B2C3D) (tstamp 5A1B2C3E)", 1)
    out = export(text, new_part(parse(text).components[0], "X2"))
    assert part(parse(out), "X2").uuid == "6F1D3C52" and out.count(b"5A1B2C3E") == 1
    assert c.footprint == part(parse(out), "X2").footprint


# ------------------------------------------------------------------------- tracks


def test_moving_track_ends():
    d = parse(EVERYTHING)
    t = d.tracks[0]
    out = export(EVERYTHING, change(ChangeKind.SET_TRACK_ENDS, t.id, {"start": {"x": 81.0, "y": 49.0}}, target="track"))
    moved = parse(out).tracks[0]
    assert (moved.start.x, moved.start.y, moved.end.x, moved.end.y) == (81, 49, 90, 49.43)
    arc = next(t for t in parse(REFERENCE).tracks if t.kind == "arc")
    assert "straight" in refusal(
        REFERENCE, change(ChangeKind.SET_TRACK_ENDS, arc.id, {"end": {"x": 1.0, "y": 1.0}}, "track")
    )


# -------------------------------------------------------------------- real boards


@pytest.mark.parametrize("name", REAL)
def test_every_kind_of_edit_on_real_boards(name):
    """One change set with every operation. ``export_changes`` parses the result again and fails if any
    object differs from what the changes say, or if anything else on the board changed."""
    path = HERE / "real" / name
    if not path.exists():
        pytest.skip(f"{name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    data = path.read_bytes()
    d = parse(data)
    modern = int(d.source.format_version or 0) >= 20211014
    changes, copper = [], {la.name for la in d.layers if la.kind == "copper"}
    for i, c in enumerate(d.components[:-1]):
        other = "bottom" if c.side == Side.TOP else "top"
        x, y, turned, mirrored = c.position.x, c.position.y, (c.rotation + 90) % 360, (180 - c.rotation) % 360
        nets = {str(k): d.nets[-1].name for k, p in enumerate(c.pads) if takes_net(p, copper)}
        state: dict = [
            {"x": x + 1.27}, {"rotation": turned}, {"rotation": 37.5, "y": y - 3},
            {"side": other, "rotation": mirrored}, {"side": other, "rotation": 45.0, "x": x - 2},
            {"value": f"value {i}", "locked": not c.locked},
            {"reference": f"NEW{i}", "pad_nets": nets},
        ][i % 7]  # fmt: skip
        if modern and i % 5 == 0:
            state |= {"properties": {"MPN": f"part {i}"}, "flags": {"exclude_from_bom": True}}
        changes.append(edit(c, **state))
    changes.append(change(ChangeKind.REMOVE_COMPONENT, d.components[-1].id, {}))
    for i, c in enumerate(d.components[:12]):
        changes.append(new_part(c, f"COPY{i}", str(uuid.uuid5(uuid.NAMESPACE_OID, str(i))), x=float(i), side="bottom"))
    t = next(t for t in d.tracks if t.kind == "segment")
    changes.append(change(ChangeKind.SET_TRACK_ENDS, t.id, {"end": {"x": 5.0, "y": 6.0}}, target="track"))
    out = export(data, *without_noops(resolve(d, collapse(changes))))
    assert len(parse(out).components) == len(d.components) + 11
