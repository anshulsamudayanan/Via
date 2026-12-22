"""Validating, merging and resolving Studio's changes. Expected values are written out by hand."""

from __future__ import annotations

import sys
import uuid
from pathlib import Path

import pytest
from pydantic import ValidationError
from via_opt.changes import Change, ChangeKind, Target, apply, collapse, resolve, without_noops

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign

sys.path.insert(0, str(Path(__file__).parents[2] / "engineering"))
from synthetic import Board

NEW = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a01"


def board() -> PCBDesign:
    b = (
        Board()
        .footprint("R1", 10, 10, [{"num": "1", "at": (-1, 0), "net": "A"}, {"num": "2", "at": (1, 0), "net": "B"}],
                   props={"MPN": "old"})
        .footprint("R2", 20, 10, [{"num": "1", "at": (-1, 0), "net": "B"}, {"num": "2", "at": (1, 0)}])
        .track((11, 10), (19, 10), 0.25, "B")
        .via((15, 12), 0.8, 0.4, "B")
    )  # fmt: skip
    return KiCadAdapter().parse(b.bytes(), filename="board.kicad_pcb")


def ch(kind: str, tid: str | None, after: dict, target: str = "component") -> Change:
    return Change(kind=ChangeKind(kind), target=Target(kind=target, id=tid or ""), before={}, after=after, reason="t")


def edit(tid: str | None, **after) -> Change:
    return ch("edit_component", tid, after)


def track(kind: str, tid: str | None, **after) -> Change:
    return ch(f"{kind}_track", tid, after, "track")


def via(kind: str, tid: str | None, **after) -> Change:
    return ch(f"{kind}_via", tid, after, "via")


def xy(x: float, y: float) -> dict[str, float]:
    return {"x": float(x), "y": float(y)}


def add(copy_of: str | None, ref: str, tid: str = NEW, **after) -> Change:
    placed = {"copy_of": copy_of, "x": 5.0, "y": 5.0, "rotation": 0.0, "side": "top", "reference": ref, **after}
    return ch("add_component", tid, placed)


# ------------------------------------------------------------------- what is accepted


@pytest.mark.parametrize(
    "after",
    [
        {"x": 2000.1}, {"x": float("nan")}, {"y": float("inf")}, {"x": "3"}, {"x": True}, {"x": None},
        {"rotation": 361.0}, {"side": "left"}, {"side": None}, {"locked": 1}, {"reference": ""}, {"reference": "  "},
        {"reference": "R1\nR2"}, {"reference": "R" * 129}, {"value": "a\x00b"}, {"value": None},
        {"properties": {"": "x"}}, {"properties": None}, {"properties": {"A": 5}}, {"flags": {"dnp": None}},
        {"flags": {"smd": True}},
        {"pad_nets": {"x": "A"}}, {"pad_nets": {"-1": "A"}}, {"colour": "red"}, {"copy_of": "x"},
    ],
)  # fmt: skip
def test_a_component_state_with_a_bad_value_is_rejected(after):
    with pytest.raises(ValidationError):
        edit("c", **after)


def test_accepted_states_are_normalized():
    after = edit("c", rotation=-90, reference=" U1 ", x=3, properties={" MPN ": None}).after
    assert after == {"rotation": 270, "reference": "U1", "x": 3, "properties": {"MPN": None}}
    assert edit("c", rotation=360.0).after == {"rotation": 0}


def test_new_components_and_track_ends_are_checked():
    assert add("c", "R9", tid=NEW.upper()).target.id == NEW
    point = {"x": 1.0, "y": 1.0}
    for bad in (
        lambda: add("c", "R9", tid="component:3"),
        lambda: ch("add_component", NEW, {"copy_of": "c", "x": 1.0}),
        lambda: ch("remove_component", "c", {"x": 1.0}),
        lambda: ch("set_track_ends", "t", {"mid": point}),
        lambda: ch("set_track_ends", "t", {"start": {"x": 1.0}}),
        lambda: ch("set_track_ends", "t", {"end": None}),
    ):
        with pytest.raises(ValidationError):
            bad()


NEW_TRACK: dict = {"start": xy(1, 1), "end": xy(2, 1), "width": 0.2, "layer": "F.Cu"}
NEW_VIA: dict = {"x": 1.0, "y": 1.0, "diameter": 0.6, "drill": 0.3}


@pytest.mark.parametrize(
    "after",
    [
        {"width": 0.0}, {"width": 100.5}, {"width": "0.2"}, {"width": float("nan")}, {"width": None}, {"width": True},
        {"start": {"x": 1.0}}, {"start": None}, {"end": {"x": 1.0, "y": 2000.5}}, {"mid": {"x": 1.0, "y": 1.0}},
        {"layer": ""}, {"layer": None}, {"net": None}, {"net": "A\x00"}, {"net": "A\nB"}, {"locked": 1}, {"x": 1.0},
    ],
)  # fmt: skip
def test_a_track_state_with_a_bad_value_is_rejected(after):
    with pytest.raises(ValidationError):
        track("edit", "t", **after)
    with pytest.raises(ValidationError):
        track("add", NEW, **{**NEW_TRACK, **after})


@pytest.mark.parametrize(
    "after",
    [
        {"diameter": 0.0}, {"drill": 0.0}, {"diameter": 101.0}, {"drill": float("inf")}, {"diameter": None},
        {"x": None}, {"y": 2000.5}, {"net": None}, {"locked": "yes"}, {"layers": ["F.Cu", "B.Cu"]}, {"width": 1.0},
    ],
)  # fmt: skip
def test_a_via_state_with_a_bad_value_is_rejected(after):
    with pytest.raises(ValidationError):
        via("edit", "v", **after)
    with pytest.raises(ValidationError):
        via("add", NEW, **{**NEW_VIA, **after})


def test_new_tracks_and_vias_need_all_of_their_geometry():
    assert track("add", NEW.upper(), **NEW_TRACK, net="A", locked=True).target.id == NEW
    assert via("add", NEW, **NEW_VIA).after == NEW_VIA
    for make, whole in ((track, NEW_TRACK), (via, NEW_VIA)):
        for name in whole:
            with pytest.raises(ValidationError, match=f"a new object needs {name}"):
                make("add", NEW, **{k: v for k, v in whole.items() if k != name})
        with pytest.raises(ValidationError, match="UUID"):
            make("add", "trk:1", **whole)
        with pytest.raises(ValidationError):
            make("remove", "t", **whole)


# --------------------------------------------------------------------------- merging


def test_edits_of_one_object_become_one_change():
    net = collapse([
        edit("a", x=1.0, properties={"MPN": "1", "Note": "n"}),
        ch("move_component", "b", {"x": 5.0, "y": 5.0}),
        edit("a", x=2.0, y=3.0, properties={"MPN": None}, pad_nets={"0": "A"}),
        ch("rotate_component", "b", {"rotation": 90}),
        ch("set_track_ends", "t", {"start": {"x": 1.0, "y": 1.0}}, "track"),
        ch("set_track_ends", "t", {"end": {"x": 2.0, "y": 2.0}}, "track"),
    ])  # fmt: skip
    assert [(c.kind.value, c.target.id, c.after) for c in net] == [
        ("edit_component", "a", {"x": 2, "y": 3, "properties": {"MPN": None, "Note": "n"}, "pad_nets": {"0": "A"}}),
        ("edit_component", "b", {"x": 5, "y": 5, "rotation": 90}),
        ("edit_track", "t", {"start": {"x": 1, "y": 1}, "end": {"x": 2, "y": 2}}),
    ]


def test_adding_editing_and_removing_merge():
    moved = collapse([add("a", "R9"), edit(NEW, x=7.0, properties={"MPN": "9"})])
    assert [c.kind for c in moved] == [ChangeKind.ADD_COMPONENT]
    assert (
        moved[0].after["x"] == 7 and moved[0].after["copy_of"] == "a" and moved[0].after["properties"] == {"MPN": "9"}
    )
    gone = ch("remove_component", NEW, {})
    assert collapse([add("a", "R9"), edit(NEW, x=7.0), gone]) == []
    assert [c.kind for c in collapse([edit("a", x=1.0), ch("remove_component", "a", {})])] == [
        ChangeKind.REMOVE_COMPONENT
    ]
    for wrong in ([ch("remove_component", "a", {}), edit("a", x=1.0)], [add("a", "R9"), add("a", "R9")],
                  [edit(NEW, x=1.0), add("a", "R9")]):  # fmt: skip
        with pytest.raises(ValueError, match=r"deleted earlier|can't be combined"):
            collapse(wrong)


def test_edits_of_one_track_or_via_become_one_change():
    net = collapse([
        ch("set_track_width", "t", {"width": 0.5}, "track"),
        ch("move_via", "v", {"x": 1.0, "y": 2.0}, "via"),
        track("edit", "t", end=xy(3, 3), layer="B.Cu"),
        ch("set_via_size", "v", {"diameter": 0.8, "drill": 0.4}, "via"),
        via("edit", "v", x=5.0, net=""),
        track("add", NEW, **NEW_TRACK),
        track("edit", NEW, width=0.4, net="A"),
        track("add", str(uuid.UUID(int=7)), **NEW_TRACK),
        track("remove", str(uuid.UUID(int=7))),
        track("edit", "u", width=1.0),
        track("remove", "u"),
    ])  # fmt: skip
    assert [(c.kind.value, c.target.id, c.after) for c in net] == [
        ("edit_track", "t", {"width": 0.5, "end": xy(3, 3), "layer": "B.Cu"}),
        ("edit_via", "v", {"x": 5, "y": 2, "diameter": 0.8, "drill": 0.4, "net": ""}),
        ("add_track", NEW, {**NEW_TRACK, "width": 0.4, "net": "A"}),
        ("remove_track", "u", {}),
    ]
    for wrong in ([track("remove", "t"), track("edit", "t", width=1.0)], [via("add", NEW, **NEW_VIA)] * 2):
        with pytest.raises(ValueError, match=r"deleted earlier|can't be combined"):
            collapse(wrong)


def test_what_does_not_change_anything_is_dropped():
    d = board()
    r1, r2 = d.components
    same = edit(r1.id, x=10.0, rotation=0.0, side="top", locked=False, reference="R1", properties={"MPN": "old"},
                flags={"dnp": False}, pad_nets={"0": "A"})  # fmt: skip
    partly = edit(r2.id, x=20.0, y=11.0, properties={"A": None, "B": "b"}, pad_nets={"0": "B", "1": "A"})
    still = ch("set_track_ends", d.tracks[0].id, {"start": {"x": 11.0, "y": 10.0}}, "track")
    left = without_noops(resolve(d, [same, partly, still]))
    assert [(c.before, c.after) for c in left] == [
        (
            {"y": 10, "properties": {"B": None}, "pad_nets": {"1": None}},
            {"y": 11, "properties": {"B": "b"}, "pad_nets": {"1": "A"}},
        )
    ]


# ------------------------------------------------------------- checks against the board


def test_before_is_read_from_the_design():
    d = board()
    r1 = d.components[0]
    lied = Change(kind=ChangeKind.EDIT_COMPONENT, target=Target(kind="component", id=r1.id), before={"x": 99.0},
                  after={"x": 3.0, "side": "bottom", "value": "1k"}, reason="t")  # fmt: skip
    gone = ch("remove_component", d.components[1].id, {})
    out = resolve(d, [lied, gone])
    assert out[0].before == {"x": 10, "side": "top", "value": ""}
    assert out[1].before == {
        "x": 20,
        "y": 10,
        "rotation": 0,
        "side": "top",
        "reference": "R2",
        "value": "",
        "footprint": "Lib:Part",
    }


def test_before_of_tracks_and_vias_is_read_from_the_design():
    d = board()
    t, v = d.tracks[0].id, d.vias[0].id
    whole_track = {"start": xy(11, 10), "end": xy(19, 10), "width": 0.25, "layer": "F.Cu", "net": "B", "locked": False}
    whole_via = {"x": 15, "y": 12, "diameter": 0.8, "drill": 0.4, "net": "B", "locked": False}
    out = resolve(d, [track("edit", t, layer="B.Cu", net=""), via("edit", v, y=3.0, locked=True)])
    assert [c.before for c in out] == [{"layer": "F.Cu", "net": "B"}, {"y": 12, "locked": False}]
    assert [c.before for c in resolve(d, [track("remove", t), via("remove", v)])] == [whole_track, whole_via]
    assert resolve(d, [track("add", NEW, **NEW_TRACK)])[0].before == {}
    still = resolve(d, [track("edit", t, **whole_track), via("edit", v, **{**whole_via, "x": 15.0, "y": 12.5})])
    assert [(c.before, c.after) for c in without_noops(still)] == [({"y": 12}, {"y": 12.5})]


def test_only_pads_with_copper_take_a_net():
    """KiCad's rule (PAD::IsOnCopperLayer): it drops the net of any other pad when it opens the file."""
    pads = [
        {"num": "1", "layers": '"F.Paste"', "size": (1, 1)},
        {"num": "2", "type": "np_thru_hole", "shape": "circle", "size": (3, 3), "drill": 3},
        {"num": "3", "type": "np_thru_hole", "shape": "circle", "size": (4, 4), "drill": 3},
        {"num": "4", "type": "np_thru_hole", "shape": "oval", "size": (3, 4), "drill": 3},
        {"num": "5", "type": "np_thru_hole", "shape": "circle", "size": (3, 3), "drill": "3 (offset 0.1 0)"},
        {"num": "6", "type": "thru_hole", "shape": "circle", "size": (3, 3), "drill": 3},
    ]
    d = KiCadAdapter().parse(Board(nets=["A"]).footprint("H1", 5, 5, pads).bytes(), filename="board.kicad_pcb")
    for i, fine in enumerate((False, False, True, True, True, True)):
        change = edit(d.components[0].id, pad_nets={str(i): "A"})
        if fine:
            resolve(d, [change])
        else:
            with pytest.raises(ValueError, match="without copper"):
                resolve(d, [change])


def test_references_have_to_stay_unique():
    d = board()
    a, b = (c.id for c in d.components)
    with pytest.raises(ValueError, match="R2 is already used"):
        resolve(d, [edit(a, reference="R2")])
    with pytest.raises(ValueError, match="R1 is already used"):
        resolve(d, [add(a, "R1")])
    with pytest.raises(ValueError, match="R9 is already used"):
        resolve(d, [add(a, "R9"), add(a, "R9", tid=str(uuid.uuid4()))])
    resolve(d, [edit(a, reference="R2"), edit(b, reference="R1")])  # swapped
    resolve(d, [ch("remove_component", b, {}), edit(a, reference="R2")])  # freed
    # A board may already hold the same reference twice (KiCad's logos do): that isn't this edit's fault.
    d.components[1].reference = "R1"
    resolve(d, [edit(a, x=1.0, reference="R1")])


def test_what_the_board_cannot_take_is_refused():
    d = board()
    a, t, v = d.components[0].id, d.tracks[0].id, d.vias[0].id
    taken = d.vias[0].id or ""
    for change, message in (
        (edit("nope", x=1.0), "isn't in this revision"), (edit(a, pad_nets={"7": "A"}), "no pad 7"),
        (edit(a, pad_nets={"0": "NEW"}), "no net called NEW"),
        (edit(a, properties={"Footprint": "x"}), "belongs to the schematic"),
        (add("nope", "R9"), "isn't in this revision"), (add(a, "R9", tid=NEW, pad_nets={"9": None}), "no pad 9"),
        (ch("set_track_ends", "nope", {"end": {"x": 1.0, "y": 1.0}}, "track"), "isn't in this revision"),
        (ch("set_copper_layer_count", "stackup", {"count": 2}, "stackup"), "can't be exported"),
        (track("edit", "nope", width=1.0), "track nope isn't in this revision"),
        (via("remove", "nope"), "via nope isn't in this revision"),
        (track("edit", t, layer="In1.Cu"), "no copper layer called In1.Cu"),
        (track("edit", t, layer="F.SilkS"), "no copper layer called F.SilkS"),
        (track("edit", t, net="NEW"), "no net called NEW"), (via("edit", v, net="NEW"), "no net called NEW"),
        (track("edit", t, end=xy(11, 10)), "same point"),
        (track("add", NEW, **{**NEW_TRACK, "end": xy(1, 1)}), "same point"),
        (via("edit", v, drill=0.8), "smaller than the via"), (via("edit", v, diameter=0.4), "smaller than the via"),
        (via("add", NEW, **{**NEW_VIA, "drill": 0.6}), "smaller than the via"),
    ):  # fmt: skip
        with pytest.raises((LookupError, ValueError), match=message):
            resolve(d, [change])
    one_sided = d.model_copy(update={"layers": [la for la in d.layers if la.name != "B.Cu"]})
    with pytest.raises(ValueError, match="other side"):
        resolve(one_sided, [edit(a, side="bottom")])
    with pytest.raises(ValueError, match="two copper layers"):
        resolve(one_sided, [via("add", NEW, **NEW_VIA)])
    for twice in ([track("add", NEW, **NEW_TRACK), via("add", NEW, **NEW_VIA)], [track("add", taken, **NEW_TRACK)]):
        with pytest.raises(ValueError, match="already on the board"):
            resolve(d, twice)


# ----------------------------------------------------------------------- the model


def test_apply_edits_adds_and_removes():
    d = board()
    r1, r2 = d.components
    turned = edit(r1.id, x=12.0, rotation=90.0, side="bottom", pad_nets={"0": None},
                  properties={"MPN": "", "Note": "n"}, flags={"dnp": True})  # fmt: skip
    new, gone = add(r2.id, "R3", rotation=180.0, x=30.0, y=20.0), ch("remove_component", r2.id, {})
    end = ch("set_track_ends", d.tracks[0].id, {"end": {"x": 11.0, "y": 14.0}}, "track")
    out = apply(d, [turned, new, gone, end])
    a, b = out.components
    # Pads at -1 and +1 along the part; at 90 degrees that is below and above its centre.
    assert [(p.position.x, p.position.y, p.rotation, p.net, p.layers) for p in a.pads] == [
        (12, 11, 90, None, ["B.Cu"]), (12, 9, 90, "B", ["B.Cu"])
    ]  # fmt: skip
    assert (a.side.value, a.layer, a.properties, a.attributes) == ("bottom", "B.Cu", {"Note": "n"}, ["dnp"])
    assert (b.id, b.uuid, b.reference) == (NEW, NEW, "R3")
    assert [(p.position.x, p.position.y, p.net) for p in b.pads] == [(31, 20, "B"), (29, 20, None)]
    assert out.tracks[0].length == 4 and (out.stats.component_count, out.stats.components_bottom) == (2, 1)
    assert out.stats.unconnected_pad_count == 2 and out.stats.pad_count == 4
    assert [c.reference for c in d.components] == ["R1", "R2"] and d.components[0].position.x == 10  # as it was


def test_apply_routes_and_unroutes():
    d = board()
    other = str(uuid.UUID(int=9))
    out = apply(d, [
        track("edit", d.tracks[0].id, start=xy(10, 6), end=xy(13, 10), width=0.5, layer="B.Cu", net="", locked=True),
        track("add", NEW, start=xy(0, 0), end=xy(0, 2), width=0.2, layer="F.Cu", net="A"),
        via("add", other, x=0.0, y=2.0, diameter=0.6, drill=0.3, net="A"),
        via("remove", d.vias[0].id),
    ])  # fmt: skip
    a, b = out.tracks
    assert (a.start.x, a.start.y, a.end.x, a.end.y, a.length) == (10, 6, 13, 10, 5)
    assert (a.width, a.layer, a.net, a.locked) == (0.5, "B.Cu", None, True)
    assert (b.id, b.uuid, b.kind, b.net, b.length) == (NEW, NEW, "segment", "A", 2)
    (v,) = out.vias
    assert (v.id, v.position.x, v.position.y, v.diameter, v.drill, v.layers, v.net) == (
        other, 0, 2, 0.6, 0.3, ["F.Cu", "B.Cu"], "A",
    )  # fmt: skip
    assert (out.stats.track_count, out.stats.via_count, out.stats.total_track_length) == (2, 1, 7)
    assert {s.name: (s.track_count, s.via_count, s.track_length) for s in out.net_stats} == {
        "A": (1, 1, 2), "B": (0, 0, 0),
    }  # fmt: skip
    assert len(d.tracks) == 1 and d.tracks[0].width == 0.25 and len(d.vias) == 1  # as it was
