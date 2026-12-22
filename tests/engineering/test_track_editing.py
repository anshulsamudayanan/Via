"""Editing tracks and vias in the original KiCad file: ends, width, layer, net, lock, new ones, removal.

What VIA writes is compared with text written by hand after KiCad's own writer of each version
(``pcb_plugin.cpp`` / ``pcb_io_kicad_sexpr.cpp``). ``scripts/kicad_compare.py`` has KiCad itself do the
same edits, and open the results.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from via_opt.changes import Change, ChangeKind, Target, apply, collapse, resolve, without_noops
from via_opt.export import export_changes

from tests.engineering.synthetic import Board
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import PCBDesign

HERE = Path(__file__).parent
EVERYTHING = (HERE / "fixtures/via_everything_v9.kicad_pcb").read_bytes()
REFERENCE = (HERE / "fixtures/via_reference_v8.kicad_pcb").read_bytes()
LEGACY = (HERE / "fixtures/via_legacy_v5.kicad_pcb").read_bytes()
MANIFEST = json.loads((HERE / "real_fixtures.json").read_text())
REAL = [fx["file"] for fx in MANIFEST["fixtures"] if fx["file"].endswith(".kicad_pcb")]
A = "6f1d3c52-6a53-4a8e-9b0e-1f0f5c1b7a01"
B = "0b8b9c1e-2f55-4a0c-8d51-55f6a1c2d302"

#: A KiCad 6/7 board as its writer lays it out: one line per track, a bare ``locked`` right behind the name.
V7 = b"""(kicad_pcb (version 20221018) (generator pcbnew)

  (general
    (thickness 1.6)
  )

  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )

  (net 0 "")
  (net 1 "GND")
  (net 2 "SIG")

  (gr_rect (start 0 0) (end 40 30)
    (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts") (tstamp 00000000-0000-4000-8000-0000000000e1))

  (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1) (tstamp 00000000-0000-4000-8000-0000000000a1))
  (segment locked (start 20 10) (end 20 20) (width 0.25) (layer "F.Cu") (net 1) (tstamp 00000000-0000-4000-8000-0000000000a2))
  (via (at 20 20) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (tstamp 00000000-0000-4000-8000-0000000000b1))

  (group "" (id 00000000-0000-4000-8000-0000000000c1)
    (members
      00000000-0000-4000-8000-0000000000a1
      00000000-0000-4000-8000-0000000000b1
    )
  )
)
"""  # noqa: E501


def parse(data: bytes) -> PCBDesign:
    return KiCadAdapter().parse(data, filename="board.kicad_pcb")


def ch(kind: str, tid: str | None, **after) -> Change:
    target = "via" if "via" in kind else "track"
    where = Target(kind=target, id=tid or "", label=None)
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


def xy(x: float, y: float) -> dict[str, float]:
    return {"x": float(x), "y": float(y)}


# ------------------------------------------------------------------- changing what is there


def test_kicad9_track_gets_every_value_and_nothing_else_moves():
    t = parse(EVERYTHING).tracks[0]
    out = export(EVERYTHING, ch("edit_track", t.id, start=xy(81, 49), width=0.4, layer="B.Cu", net="GND", locked=True))
    text = EVERYTHING.decode()
    s = text.index("\t(segment\n")
    e = text.index("\n\t)", s)
    old = text[s:e]
    assert old.count("\n") == 6  # start, end, width, layer, net, uuid
    gnd = next(line for line in text.split("\n") if line.endswith('"GND")')).split()[1]
    lines = old.split("\n")
    new = ["\t(segment", "\t\t(start 81 49)", lines[2], "\t\t(width 0.4)", "\t\t(locked yes)", '\t\t(layer "B.Cu")',
           f"\t\t(net {gnd})", lines[6]]  # fmt: skip
    assert lines[2] == "\t\t(end 90 49.43)" and lines[6].startswith("\t\t(uuid ")
    assert out.decode() == text[:s] + "\n".join(new) + text[e:]


def test_kicad7_lock_is_a_word_behind_the_name():
    d = parse(V7)
    assert [t.locked for t in d.tracks] == [False, True] and not d.vias[0].locked
    out = export(
        V7,
        ch("edit_track", d.tracks[0].id, locked=True),
        ch("edit_track", d.tracks[1].id, locked=False, net=""),
        ch("edit_via", d.vias[0].id, locked=True, x=21.0, y=20.5, diameter=0.9, drill=0.5, net="SIG"),
    )
    assert out == swapped(
        V7,
        ("(segment (start 10 10)", "(segment locked (start 10 10)"),
        ('(segment locked (start 20 10) (end 20 20) (width 0.25) (layer "F.Cu") (net 1)',
         '(segment (start 20 10) (end 20 20) (width 0.25) (layer "F.Cu") (net 0)'),
        ('(via (at 20 20) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1)',
         '(via locked (at 21 20.5) (size 0.9) (drill 0.5) (layers "F.Cu" "B.Cu") (net 2)'),
    )  # fmt: skip


def test_kicad5_lock_is_a_bit_of_the_status():
    d = parse(LEGACY)
    locked = export(LEGACY, ch("edit_track", d.tracks[0].id, locked=True, layer="F.Cu"))
    line = "(segment (start 10 10) (end 20 10) (width 0.4) (layer {}) (net 1){})"
    assert locked == swapped(LEGACY, (line.format("B.Cu", ""), line.format("F.Cu", " (status 40000)")))
    t = parse(locked).tracks[0]
    assert t.locked and not parse(locked).tracks[1].locked
    # Unlocking takes the bit out again and keeps the others.
    assert export(locked, ch("edit_track", t.id, locked=False, layer="B.Cu")) == LEGACY
    routed = swapped(locked, ("(status 40000)", "(status 440000)"))
    unlocked = export(routed, ch("edit_track", parse(routed).tracks[0].id, locked=False))
    assert unlocked == swapped(locked, ("(status 40000)", "(status 400000)"))


def test_a_via_keeps_what_via_does_not_model():
    via = '(via (at 20 20) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1)'
    data = swapped(V7, (via, via.replace("(net 1)", "(remove_unused_layers) (keep_end_layers) (free) (net 1)")))
    out = export(data, ch("move_via", parse(data).vias[0].id, x=5.0, y=6.0))
    assert out == swapped(data, ("(at 20 20)", "(at 5 6)"))


def test_a_track_with_open_solder_mask_keeps_its_layers():
    data = (
        Board().track((1, 1), (5, 1), 0.3, "A").text()
        .replace('(layer "F.Cu") (net 1', '(layers "F.Cu" "F.Mask") (net 1')
    ).encode()  # fmt: skip
    d = parse(data)
    assert d.tracks[0].layer == "F.Cu"
    assert export(data, ch("edit_track", d.tracks[0].id, width=0.5)) == data.replace(b"(width 0.3)", b"(width 0.5)")
    result = export_changes(data, None, [ch("edit_track", d.tracks[0].id, layer="B.Cu")])
    assert result.data == data and "solder mask is open" in result.refused[0][1]


# ------------------------------------------------------------------------------- new ones


def test_new_track_and_via_in_kicad9_format():
    out = export(
        EVERYTHING,
        ch("add_track", A, start=xy(90, 49.43), end=xy(95.5, 54.93), width=0.25, layer="F.Cu", net='SIG "A"',
           locked=True),
        ch("add_via", B, x=95.5, y=54.93, diameter=0.6, drill=0.3, net='SIG "A"'),
    )  # fmt: skip
    text = EVERYTHING.decode()
    code = next(line for line in text.split("\n") if line.endswith('"SIG \\"A\\"")')).split()[1]
    behind = text.index("\n\t)", text.index("\t(segment\n")) + 3
    assert (
        out.decode()
        == text[:behind]
        + f"""
	(segment
		(start 90 49.43)
		(end 95.5 54.93)
		(width 0.25)
		(layer "F.Cu")
		(net {code})
		(locked yes)
		(uuid "{A}")
	)
	(via
		(at 95.5 54.93)
		(size 0.6)
		(drill 0.3)
		(layers "F.Cu" "B.Cu")
		(net {code})
		(uuid "{B}")
	)"""
        + text[behind:]
    )
    d = parse(out)
    assert (d.tracks[-1].id, d.tracks[-1].locked, d.vias[-1].id, d.vias[-1].net) == (A, True, B, 'SIG "A"')


def test_new_track_and_via_in_kicad7_and_kicad5_format():
    track = ch("add_track", A, start=xy(1, 2), end=xy(3, 2), width=0.2, layer="B.Cu", net="GND", locked=True)
    via = ch("add_via", B, x=3.0, y=2.0, diameter=0.6, drill=0.3)
    last = "(tstamp 00000000-0000-4000-8000-0000000000b1))\n"
    assert export(V7, track, via) == swapped(V7, (last, last + (
        f'  (segment locked (start 1 2) (end 3 2) (width 0.2) (layer "B.Cu") (net 1) (tstamp {A}))\n'
        f'  (via (at 3 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (tstamp {B}))\n'
    )))  # fmt: skip
    text = LEGACY.decode()
    vias = [line for line in text.split("\n") if line.startswith("  (via ")]
    last = vias[-1] if vias else "  (segment (start 10 2.38) (end 20 2.38) (width 0.25) (layer F.Cu) (net 2))"
    assert export(LEGACY, track, via) == swapped(LEGACY, (last, last + (
        "\n  (segment (start 1 2) (end 3 2) (width 0.2) (layer B.Cu) (net 1) (tstamp 6F1D3C52) (status 40000))"
        "\n  (via (at 3 2) (size 0.6) (drill 0.3) (layers F.Cu B.Cu) (net 0) (tstamp 0B8B9C1E))"
    )))  # fmt: skip


def test_the_first_track_of_a_board_goes_behind_its_drawings():
    data = Board().footprint("R1", 5, 5, [{"net": "A"}]).bytes()
    out = export(data, ch("add_track", A, start=xy(5, 5), end=xy(9, 5), width=0.25, layer="F.Cu", net="A"))
    assert out.decode().index("(gr_rect") < out.decode().index("(segment")
    assert [t.net for t in parse(out).tracks] == ["A"]


def test_a_via_spans_all_copper_of_a_four_layer_board():
    data = Board(copper=("F.Cu", "In1.Cu", "In2.Cu", "B.Cu")).footprint("R1", 5, 5, [{"net": "A"}]).bytes()
    out = export(
        data,
        ch("add_via", B, x=5.0, y=5.0, diameter=0.6, drill=0.3, net="A"),
        ch("add_track", A, start=xy(5, 5), end=xy(9, 5), width=0.25, layer="In2.Cu", net="A"),
    )
    d = parse(out)
    assert d.vias[0].layers == ["F.Cu", "B.Cu"] and d.tracks[0].layer == "In2.Cu"


# ------------------------------------------------------------------------------- removal


def test_removing_takes_an_object_out_of_its_group_too():
    d = parse(V7)
    out = export(V7, ch("remove_track", d.tracks[0].id), ch("remove_via", d.vias[0].id))
    lines = V7.decode().split("\n")
    gone = ("0000000000a1", "0000000000b1")
    assert out.decode().split("\n") == [line for line in lines if not any(g in line for g in gone)]
    left = parse(out)
    assert len(left.tracks) == 1 and left.vias == [] and left.stats.track_count == 1 and left.stats.via_count == 0


def test_removing_a_track_takes_it_out_of_its_tuning_pattern():
    a, b, c = ids = [f"00000000-0000-4000-8000-0000000000d{i}" for i in range(3)]
    tracks = "".join(
        f'(segment (start {i} 1) (end {i + 1} 1) (width 0.2) (layer "F.Cu") (net 0) (uuid "{u}"))\n'
        for i, u in enumerate(ids)
    )
    pattern = f'(generated (uuid "{A}") (type tuning_pattern) (members "{a}" "{b}" "{c}"))\n'
    group = b'\t(group "Pair"'
    out = export(EVERYTHING.replace(group, (tracks + pattern).encode() + group), ch("remove_track", b)).decode()
    assert f'(members "{a}" "{c}")' in out and b not in out


def test_new_ones_survive_when_the_last_old_one_goes():
    d = parse(V7)
    new = ch("add_track", A, start=xy(1, 2), end=xy(3, 2), width=0.2, layer="B.Cu", net="GND")
    out = parse(export(V7, ch("remove_via", d.vias[0].id), new))
    assert out.vias == [] and [t.id for t in out.tracks] == [d.tracks[0].id, d.tracks[1].id, A]


# --------------------------------------------------------- the model agrees with the file


def test_applied_changes_and_the_saved_file_have_the_same_statistics():
    d = parse(V7)
    changes = [
        ch("add_track", A, start=xy(20, 20), end=xy(23, 24), width=0.2, layer="B.Cu", net="SIG"),
        ch("edit_track", d.tracks[0].id, end=xy(13, 10)),
        ch("remove_track", d.tracks[1].id),
        ch("add_via", B, x=23.0, y=24.0, diameter=0.6, drill=0.3, net="SIG"),
    ]
    after, saved = apply(d, changes), parse(export(V7, *changes))
    assert after.stats == saved.stats and after.net_stats == saved.net_stats
    # 3 mm of GND are left (10 -> 13), and SIG has a new 3-4-5 triangle's side.
    lengths = {s.name: (s.track_count, s.via_count, s.track_length) for s in saved.net_stats}
    assert lengths == {"GND": (1, 1, 3.0), "SIG": (1, 1, 5.0)}
    assert saved.stats.total_track_length == 8.0


# --------------------------------------------------------------------------- real boards


@pytest.mark.parametrize("name", REAL)
def test_every_kind_of_track_and_via_edit_on_real_boards(name):
    """Every track and via of the board is changed or removed, and as many are added. ``export_changes``
    parses the result again and fails if anything differs from what the changes say."""
    path = HERE / "real" / name
    if not path.exists():
        pytest.skip(f"{name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    data = path.read_bytes()
    d = parse(data)
    nets, copper = [n.name for n in d.nets if n.name], [la.name for la in d.layers if la.kind == "copper"]
    changes = []
    for i, t in enumerate(d.tracks):
        state: dict = [
            {"start": xy(t.start.x + 0.1, t.start.y)}, {"end": xy(t.end.x, t.end.y - 1.13)}, {"width": 0.333},
            {"layer": copper[i % len(copper)]}, {"net": nets[i % len(nets)]}, {"net": ""}, {"locked": not t.locked}, {},
        ][i % 8]  # fmt: skip
        changes.append(ch("edit_track", t.id, **state) if state else ch("remove_track", t.id))
        new = {"start": xy(i % 90, i // 90), "end": xy(i % 90 + 1, i // 90), "width": 0.2, "layer": copper[-1]}
        changes.append(ch("add_track", str(uuid.uuid5(uuid.NAMESPACE_OID, f"t{i}")), **new, net=nets[i % len(nets)]))
    for i, v in enumerate(d.vias):
        state = [
            {"x": v.position.x + 1}, {"diameter": 1.0, "drill": 0.5}, {"net": nets[i % len(nets)]},
            {"locked": not v.locked}, {},
        ][i % 5]  # fmt: skip
        changes.append(ch("edit_via", v.id, **state) if state else ch("remove_via", v.id))
        new = {"x": float(i % 90), "y": 99.0, "diameter": 0.6, "drill": 0.3, "locked": i % 2 == 0}
        changes.append(ch("add_via", str(uuid.uuid5(uuid.NAMESPACE_OID, f"v{i}")), **new))
    out = parse(export(data, *changes))
    assert len(out.tracks) == 2 * len(d.tracks) - len(d.tracks) // 8
    assert len(out.vias) == 2 * len(d.vias) - len(d.vias) // 5
