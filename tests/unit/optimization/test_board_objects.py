"""Checking and applying changes to zones, drawings, texts and layers. Expected values are written out by hand."""

from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest
from pydantic import ValidationError
from via_opt.changes import Change, ChangeKind, Target, apply, collapse, own_edges, resolve, without_noops

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign

sys.path.insert(0, str(Path(__file__).parents[2] / "engineering"))
from synthetic import Board, uid

NEW = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a01"
BOX = [(1.0, 1.0), (9.0, 1.0), (9.0, 9.0), (1.0, 9.0)]
RULES = {"tracks": False, "vias": False, "pads": True, "copper_pour": False, "footprints": True}
ZONE = {"outline": BOX, "layers": ["F.Cu"]}
LINE = {"shape": "line", "points": [(1.0, 1.0), (5.0, 1.0)], "width": 0.1, "layer": "F.SilkS"}
TEXT = {"text": "A", "x": 1.0, "y": 1.0, "layer": "F.SilkS", "width": 1.0, "height": 1.0, "thickness": 0.15}


def board(version: str = "20240108") -> PCBDesign:
    """One filled zone, a keep-out, a rounded zone, a line and a text on the silkscreen, and a 40 x 30 mm outline."""
    b = Board(nets=["GND", "SIG"]).zone("GND", "B.Cu", BOX, BOX)
    corners = " ".join(f"(xy {x} {y})" for x, y in BOX)
    b.items += [
        f'(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "{uid()}") (keepout (tracks not_allowed) '
        f"(vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (polygon (pts {corners})))",
        f'(zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "{uid()}") (min_thickness 0.25) (fill (thermal_gap 0.5) '
        "(thermal_bridge_width 0.5)) (polygon (pts (xy 1 1) (arc (start 9 1) (mid 13 5) (end 9 9)) (xy 1 9))))",
        f'(gr_line (start 1 2) (end 5 2) (stroke (width 0.1) (type solid)) (layer "F.SilkS") (uuid "{uid()}"))',
        f'(gr_text "Hi" (at 3 3 0) (layer "F.SilkS") (uuid "{uid()}") (effects (font (size 1 1) (thickness 0.15))))',
    ]
    text = b.text().replace("(version 20240108)", f"(version {version})")
    return KiCadAdapter().parse(text.encode(), filename="board.kicad_pcb")


def ch(kind: str, tid: str | None = NEW, /, **after) -> Change:
    what = {"set_copper_layer_count": "stackup"}.get(kind, kind.split("_")[1])
    return Change(kind=ChangeKind(kind), target=Target(kind=what, id=tid or ""), before={}, after=after, reason="t")


# ------------------------------------------------------------------- what is accepted


@pytest.mark.parametrize(
    ("kind", "base", "bad"),
    [
        ("zone", ZONE, [
            {"outline": BOX[:2]}, {"outline": None}, {"outline": [(1.0, 1.0, 1.0)] * 3}, {"layers": []},
            {"outline": [(0.0, 3000.0)] * 3}, {"outline": [(1.0, 1.0)] * 5001}, {"holes": [BOX[:2]]},
            {"priority": -1}, {"priority": 1.5}, {"clearance": -0.1}, {"clearance": float("inf")},
            {"min_thickness": 0.02}, {"pad_connection": "maybe"}, {"islands": "some"}, {"smoothing": "round"},
            {"keepout": None}, {"keepout": {"tracks": False}}, {"locked": 1}, {"name": "a\nb"}, {"colour": "red"},
        ]),
        ("graphic", LINE, [
            {"points": [(1.0, 1.0)]}, {"width": -0.1}, {"width": 101.0}, {"filled": "yes"}, {"shape": "curve"},
            {"shape": None}, {"layer": ""}, {"locked": None},
        ]),
        ("text", TEXT, [
            {"text": ""}, {"text": "a\x00"}, {"text": "a\u2028b"}, {"text": "x" * 2001}, {"width": 0.0}, {"x": "1"},
            {"height": 101.0}, {"thickness": None}, {"align": "middle"}, {"rotation": 400.0}, {"bold": "yes"},
        ]),
    ],
)  # fmt: skip
def test_bad_values_are_rejected(kind, base, bad):
    ch(f"add_{kind}", **base)
    for after in bad:
        with pytest.raises(ValidationError):
            ch(f"add_{kind}", **{**base, **after})
        if "shape" not in after:  # what a drawing is doesn't change
            with pytest.raises(ValidationError):
                ch(f"edit_{kind}", "z", **after)
    for name in base:
        with pytest.raises(ValidationError, match="Field required" if name == "shape" else f"needs {name}"):
            ch(f"add_{kind}", **{k: v for k, v in base.items() if k != name})
    with pytest.raises(ValidationError, match="UUID"):
        ch(f"add_{kind}", "not one", **base)


def test_layer_changes_have_their_limits():
    for count in (0, 1, 3, 34, 4.0, None, "4"):
        with pytest.raises(ValidationError):
            ch("set_copper_layer_count", "stackup", count=count)
    for after in ({"user_name": "x" * 65}, {"user_name": "a\nb"}, {"type": "ground"}, {"index": 3}):
        with pytest.raises(ValidationError):
            ch("edit_layer", "F.Cu", **after)
    for name in (
        "signal",
        "a/b",
        "a\\b",
        "a:b",
        "50%",
        'a"b',
        "<a",
        "a>",
        "a|b",
        "a?",
        "a*",
    ):  # as in KiCad's own dialog
        with pytest.raises(ValidationError, match="can't be 'signal' or have one of"):
            ch("edit_layer", "F.Cu", user_name=name)


def test_layers_keep_names_of_their_own():
    d = board()
    rename = [ch("edit_layer", "F.Cu", user_name="B.Cu"), ch("edit_layer", "B.Cu", user_name="F.Cu")]
    with pytest.raises(ValueError, match=r"B\.Cu is already the name of another layer"):
        resolve(d, rename[:1])
    resolve(d, rename)  # two that swap theirs
    with pytest.raises(ValueError, match="Ground is already the name of another layer"):
        resolve(d, [ch("edit_layer", "F.Cu", user_name="Ground"), ch("edit_layer", "B.Cu", user_name="Ground")])
    with pytest.raises(ValueError, match=r"B\.Cu is already"):  # without a name it is called B.Cu
        resolve(d, [ch("edit_layer", "F.Cu", user_name="B.Cu"), ch("edit_layer", "B.Cu", user_name="")])


# ---------------------------------------------------------------- what the board can take


def test_what_the_board_cannot_take_is_refused():
    d = board()
    pour, area, rounded = (z.id for z in d.zones)
    line, text = d.graphics[0].id, d.texts[0].id
    edge = own_edges(d)[0].id
    crossed = [(1.0, 1.0), (9.0, 9.0), (9.0, 1.0), (1.0, 9.0)]
    flat = [(1.0, 1.0), (2.0, 1.0), (3.0, 1.0)]
    away = [[(20.0, 20.0), (21.0, 20.0), (21.0, 21.0)]]
    for change, message in (
        (ch("edit_zone", "nope", name="x"), "zone nope isn't in this revision"),
        (ch("edit_graphic", "nope", width=1.0), "drawing nope isn't in this revision"),
        (ch("remove_text", "nope"), "text nope isn't in this revision"),
        (ch("edit_layer", "Nope", type="power"), "layer Nope isn't in this revision"),
        (ch("add_zone", **{**ZONE, "outline": crossed}), "the outline crosses itself"),
        (ch("add_zone", **{**ZONE, "outline": flat}), "the outline has no area"),
        (ch("add_zone", **ZONE, holes=away), "has to lie inside the outline"),
        (ch("edit_zone", pour, holes=[crossed]), "a cut-out crosses itself"),
        (ch("add_zone", **{**ZONE, "layers": ["In1.Cu"]}), "no layer called In1.Cu"),
        (ch("edit_zone", pour, layers=["F.Cu", "F.SilkS"]), "either on copper layers or on other ones"),
        (ch("edit_zone", pour, layers=["F.Cu", "F.Cu"]), "on the same layer twice"),
        (ch("edit_zone", pour, layers=["F.SilkS"]), "only a zone on copper can have a net"),
        (ch("edit_zone", pour, net="NEW"), "no net called NEW"),
        (ch("edit_zone", area, net="GND"), "only a zone on copper can have a net"),
        (ch("edit_zone", area, clearance=0.2), "a keep-out area has no copper"),
        (ch("edit_zone", pour, keepout=RULES), "can't become a keep-out area"),
        (ch("add_zone", **ZONE, min_thickness=0.3, thermal_bridge=0.2), "spokes"),
        (ch("edit_zone", rounded, outline=BOX), "only move it as a whole"),
        (ch("add_graphic", **{**LINE, "points": [(1.0, 1.0), (1.0, 1.0)]}), "the line has no size"),
        (ch("add_graphic", **{**LINE, "points": BOX}), "a line can't have 4 points"),
        (ch("add_graphic", **{**LINE, "shape": "rect"}), "the rect has no size"),
        (ch("add_graphic", **{**LINE, "shape": "polygon"}), "a polygon can't have 2 points"),
        (ch("add_graphic", **{**LINE, "shape": "arc", "points": flat}), "the arc has no size"),
        (ch("add_graphic", **{**LINE, "width": 0.0}), "needs a line width"),
        (ch("edit_graphic", line, filled=True), "a line can't be filled"),
        (ch("edit_graphic", line, layer="Nope"), "no layer called Nope"),
        (ch("edit_graphic", line, net="GND"), "only a drawing on copper can have a net"),
        (ch("edit_graphic", edge, width=0.0), "needs a line width"),
        (ch("edit_text", text, text=" \n "), "can't be empty"),
        (ch("edit_text", text, layer="Edge.Cuts"), "can't be part of the board outline"),
        (ch("edit_layer", "F.SilkS", type="power"), "only a copper layer"),
    ):  # fmt: skip
        with pytest.raises((LookupError, ValueError), match=message):
            resolve(d, [change])
    # Moving a rounded zone is fine, and so is a thin spoke that never becomes copper.
    moved = [(p.x + 1, p.y) for p in d.zones[2].outline]
    resolve(d, [ch("edit_zone", rounded, outline=moved)])
    resolve(d, [ch("add_zone", **ZONE, min_thickness=0.3, thermal_bridge=0.2, pad_connection="solid")])


def test_what_an_older_kicad_cannot_store_is_refused():
    v5, v6, v7 = board("20171130"), board("20211014"), board("20221018")
    line, text = v5.graphics[0].id, v5.texts[0].id
    pour, area = (z.id for z in v5.zones[:2])
    for change, message in (
        (ch("edit_zone", pour, name="x"), "since KiCad 6"), (ch("edit_zone", pour, locked=True), "since KiCad 6"),
        (ch("edit_zone", pour, islands="never"), "since KiCad 6"),
        (ch("edit_zone", pour, layers=["F.Cu", "B.Cu"]), "several layers since KiCad 6"),
        (ch("edit_zone", area, keepout={**RULES, "pads": False}), "pads and footprints since KiCad 6"),
        (ch("add_graphic", **{**LINE, "shape": "rect", "points": [(1.0, 1.0), (2.0, 2.0)]}), "draw four lines"),
        (ch("add_graphic", **{**LINE, "shape": "circle"}, filled=True), "fills every polygon"),
        (ch("edit_graphic", line, locked=True), "locked since KiCad 6"),
        (ch("edit_text", text, locked=True), "locked since KiCad 7"),
        (ch("edit_layer", "F.Cu", user_name="Top"), "KiCad 5 names layers in every object"),
    ):  # fmt: skip
        with pytest.raises((LookupError, ValueError), match=message):
            resolve(v5, [change])
        if "KiCad 7" not in message:
            resolve(v6, [_on(v6, v5, change)])
    with pytest.raises(LookupError, match="since KiCad 7"):
        resolve(v6, [ch("edit_text", v6.texts[0].id, locked=True)])
    with pytest.raises(LookupError, match="net since KiCad 8"):
        resolve(v7, [ch("add_graphic", **{**LINE, "layer": "F.Cu"}, net="GND")])
    resolve(board(), [ch("add_graphic", **{**LINE, "layer": "F.Cu"}, net="GND")])


def _on(d: PCBDesign, was: PCBDesign, change: Change) -> Change:
    """The same change for the same object of another parse, where it has another id."""
    lists = [("zones", d, was), ("graphics", d, was), ("texts", d, was)]
    ids = {o.id: n.id for name, a, b in lists for n, o in zip(getattr(a, name), getattr(b, name), strict=True)}
    target = change.target.model_copy(update={"id": ids.get(change.target.id, change.target.id)})
    return change.model_copy(update={"target": target})


# ----------------------------------------------------------------------- the model


def test_before_and_no_ops_come_from_the_board():
    d = board()
    pour, area = d.zones[0], d.zones[1]
    made = resolve(d, [
        ch("edit_zone", pour.id, outline=[*BOX[:3], (1.0, 9.5)], net="GND", clearance=0.0),
        ch("edit_zone", area.id, keepout={**RULES, "vias": True}),
        ch("edit_graphic", d.graphics[0].id, points=[(1.0, 2.0), (5.0, 2.0)], width=0.1),
        ch("edit_text", d.texts[0].id, text="Hi", bold=True),
        ch("edit_layer", "F.Cu", user_name="", type="power"),
        ch("remove_zone", d.zones[2].id),
        ch("set_copper_layer_count", "stackup", count=2),
    ])  # fmt: skip
    assert made[0].before == {"outline": [list(p) for p in BOX], "net": "GND", "clearance": 0.0}
    assert made[5].before["net"] == "GND" and made[5].before["min_thickness"] == 0.25
    left = {(c.kind.value, c.target.id): (c.before, c.after) for c in without_noops(made)}
    assert left.pop(("remove_zone", d.zones[2].id or ""))
    assert left == {
        ("edit_zone", pour.id): ({"outline": [list(p) for p in BOX]}, {"outline": [*BOX[:3], (1.0, 9.5)]}),
        ("edit_zone", area.id): ({"keepout": RULES}, {"keepout": {**RULES, "vias": True}}),
        ("edit_text", d.texts[0].id): ({"bold": False}, {"bold": True}),
        ("edit_layer", "F.Cu"): ({"type": "signal"}, {"type": "power"}),
    }


def test_apply_edits_adds_and_removes():
    d = board()
    pour, area, rounded = d.zones
    late = str(uuid.uuid4())
    out = apply(d, resolve(d, [
        ch("edit_zone", pour.id, name="Ground"),
        ch("remove_zone", rounded.id),
        ch("add_zone", **ZONE, net="SIG", priority=2),
        ch("add_zone", late, **{**ZONE, "layers": ["B.Cu"]}, keepout=RULES),
        ch("add_graphic", str(uuid.uuid4()), **LINE),
        ch("edit_text", d.texts[0].id, y=7.5, mirrored=True),
        ch("edit_layer", "B.Cu", user_name="Ground"),
    ]))  # fmt: skip
    assert [z.name for z in out.zones] == ["Ground", None, None, None]
    assert out.zones[0].filled  # its name changes nothing about its copper
    new, keep = out.zones[2:]
    assert (new.id, new.uuid, new.net, new.area, new.priority, new.fills) == (NEW, NEW, "SIG", 64.0, 2, [])
    assert (new.min_thickness, new.thermal_gap, new.thermal_bridge) == (0.25, 0.5, 0.5)
    assert keep.id == late and keep.keepout and keep.keepout_rules is not None
    assert keep.keepout_rules.model_dump() == RULES
    assert [(p.x, p.y) for p in out.graphics[-1].points] == [(1.0, 1.0), (5.0, 1.0)]
    assert (out.texts[0].position.y, out.texts[0].mirrored) == (7.5, True)
    assert next(la for la in out.layers if la.name == "B.Cu").user_name == "Ground"
    assert out.stats.zone_count == 4 and d.stats.zone_count == 3
    # The original is untouched.
    assert (d.zones[0].name, len(d.zones), len(d.graphics)) == (None, 3, 1) and area == out.zones[1]
    assert not apply(d, resolve(d, [ch("edit_zone", pour.id, priority=1)])).zones[0].filled


def test_the_outline_is_made_of_drawings():
    """A 40 x 30 mm rectangle; taken out of the outline the board has none, and four lines make a new one."""
    d = board()
    edge = own_edges(d)[0].id
    gone = apply(d, resolve(d, [ch("edit_graphic", edge, layer="F.SilkS")]))
    assert own_edges(gone) == [] and not gone.outline.closed and [g.id for g in gone.graphics][-1] == edge
    corners = [(0.0, 0.0), (20.0, 0.0), (20.0, 10.0), (0.0, 10.0)]
    sides = [
        ch("add_graphic", str(uuid.uuid4()), shape="line", points=[a, b], width=0.05, layer="Edge.Cuts")
        for a, b in zip(corners, corners[1:] + corners[:1], strict=True)
    ]
    out = apply(d, resolve(d, [ch("remove_graphic", edge), *sides]))
    assert out.outline.closed and (out.stats.board_width, out.stats.board_height) == (20.0, 10.0)
    assert not apply(d, resolve(d, [ch("remove_graphic", edge), *sides[:3]])).outline.closed


def test_new_layers_can_be_used_and_named_at_once():
    d = board()
    four = ch("set_copper_layer_count", "stackup", count=4)
    zone = ch("add_zone", **{**ZONE, "layers": ["In1.Cu"]}, net="GND")
    name = ch("edit_layer", "In1.Cu", user_name="Ground", type="power")
    made = without_noops(resolve(d, [zone, name, four]))
    assert [c.before for c in made] == [{}, {"user_name": "", "type": "signal"}, {"count": 2}]
    out = apply(d, made)
    copper = [(la.name, la.user_name, la.source_type) for la in out.layers if la.kind == "copper"]
    assert copper == [("F.Cu", None, "signal"), ("In1.Cu", "Ground", "power"), ("In2.Cu", None, "signal"),
                      ("B.Cu", None, "signal")]  # fmt: skip
    # Layers that came and went while editing leave nothing behind, whatever they were called.
    net = collapse([four, name, ch("set_copper_layer_count", "stackup", count=2)])
    assert [c.after for c in net] == [{"count": 2}, name.after] and without_noops(resolve(d, net)) == []
    # What a layer that goes was called doesn't matter either, but what is on it does.
    two = ch("set_copper_layer_count", "stackup", count=2)
    fewer = resolve(out, [ch("edit_layer", "In1.Cu", type="mixed"), ch("remove_zone"), two])
    assert [c.kind.value for c in without_noops(fewer)] == ["remove_zone", "set_copper_layer_count"]
    with pytest.raises(ValueError, match=r"In1\.Cu and In2\.Cu can't go while something is on it: 1 zone"):
        resolve(out, [two])


def test_collapse_merges_what_happened_to_one_object():
    z = "z"
    assert [c.after for c in collapse([ch("edit_zone", z, name="A"), ch("edit_zone", z, clearance=0.3, name="B")])] == [
        {"name": "B", "clearance": 0.3}
    ]
    grown = [(0.0, 0.0), (9.0, 1.0), (9.0, 9.0)]
    net = collapse([ch("add_zone", **ZONE), ch("edit_zone", NEW, outline=grown)])
    assert [(c.kind.value, c.after) for c in net] == [("add_zone", {**ZONE, "outline": grown})]
    assert collapse([ch("add_text", **TEXT), ch("edit_text", NEW, bold=True), ch("remove_text", NEW)]) == []
    with pytest.raises(ValueError, match="deleted earlier"):
        collapse([ch("remove_graphic", z), ch("edit_graphic", z, width=0.3)])


def test_filling_zones_is_a_step_without_values():
    d = board()
    fill = ch("fill_zones", "zones")
    (got,) = resolve(d, [fill])
    assert (got.before, got.after) == ({"zones": 2}, {})  # the keep-out has no copper
    assert without_noops([got]) == [got]
    assert apply(d, [got]) == d  # KiCad makes the copper, once the file is written
    # Twice is once, and it counts for the board as it is in the end, wherever it comes in the list.
    line = ch("add_graphic", **LINE)
    assert [c.kind for c in collapse([fill, line, ch("fill_zones", "all")])] == ["fill_zones", "add_graphic"]
    gone = resolve(d, [ch("remove_zone", z.id) for z in d.zones if not z.keepout] + [fill])
    assert [c.kind for c in without_noops(gone)] == ["remove_zone", "remove_zone"]
    with pytest.raises(ValidationError):
        ch("fill_zones", "zones", clearance=0.2)
