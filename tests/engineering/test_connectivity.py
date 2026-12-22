"""Which copper hangs together: hand-made boards with answers worked out by hand, and real boards against KiCad."""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest

from tests.engineering.synthetic import Board
from via_pcb import parse_pcb
from via_pcb.analysis.connectivity import connectivity, ratsnest
from via_pcb.models import ZoneFill

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from kicad_connectivity import digest, taken  # noqa: E402

KICAD = json.loads((Path(__file__).parent / "fixtures/kicad_connectivity.json").read_text())
REAL = sorted((Path(__file__).parent / "real").glob("*.kicad_pcb"))

HOLE = {"type": "thru_hole", "shape": "circle", "size": (1.6, 1.6), "drill": 0.8}


def nets(board: Board):
    return connectivity(parse_pcb(board.bytes(), filename="synthetic.kicad_pcb"))


def test_a_track_joins_what_its_copper_reaches_not_only_what_its_ends_hit():
    # The pads are 1 x 1 mm at x = 10 and x = 20. A 0.5 mm track from 10.7 to 19.3 ends outside both, but its round
    # ends reach 0.25 mm further, to 10.45 and 19.55: 0.05 mm into each pad.
    board = Board().footprint("P1", 10, 10, [{"net": "A"}]).footprint("P2", 20, 10, [{"net": "A"}])
    assert nets(board.track((10.7, 10), (19.3, 10), 0.5, "A"))["A"].missing == 0
    # 0.25 mm narrower ends reach only 0.125 mm further: 10.575, outside.
    board = Board().footprint("P1", 10, 10, [{"net": "A"}]).footprint("P2", 20, 10, [{"net": "A"}])
    copper = nets(board.track((10.7, 10), (19.3, 10), 0.25, "A"))["A"]
    assert (copper.missing, [len(g) for g in copper.groups]) == (2, [1, 1, 1])
    # What's missing is drawn from the pads' centres to the track's ends: 0.7 mm each.
    lines = ratsnest(copper.groups)
    assert [round(d, 6) for d, _, _ in lines] == [0.7, 0.7]
    assert {p for _, a, b in lines for p in (a, b)} == {(10.0, 10.0), (10.7, 10.0), (19.3, 10.0), (20.0, 10.0)}


def test_copper_of_another_net_or_layer_joins_nothing():
    def pads() -> Board:
        return Board().footprint("P1", 10, 10, [{"net": "A"}]).footprint("P2", 20, 10, [{"net": "A"}])

    assert nets(pads().track((10, 10), (20, 10), 0.25, "B"))["A"].missing == 1
    assert nets(pads().track((10, 10), (20, 10), 0.25, "A", layer="B.Cu"))["A"].missing == 2
    # Copper without a net has no connections to miss.
    assert set(nets(pads().track((10, 10), (20, 10), 0.25, ""))) == {"A"}


def test_pads_with_the_same_number_are_two_pieces_of_copper():
    pads = [{"num": "1", "net": "A"}, {"num": "1", "at": (5, 0), "net": "A"}]
    assert nets(Board().footprint("P1", 10, 10, pads))["A"].missing == 1


def filled(*islands, stroke=0.0, net="GND", layer="B.Cu"):
    return [ZoneFill.of(layer, list(points), stroke) for points in islands]


def with_fills(board: Board, *fills_of_zones):
    design = parse_pcb(board.bytes(), filename="synthetic.kicad_pcb")
    for zone, fills in zip(design.zones, fills_of_zones, strict=True):
        zone.filled, zone.fills = fills is None or bool(fills), fills
    return connectivity(design)["GND"]


def square(x1, y1, x2, y2):
    return [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]


def test_filled_copper_joins_not_the_outline_of_the_zone():
    def board() -> Board:
        b = Board().footprint("J1", 10, 10, [HOLE | {"net": "GND"}]).footprint("J2", 20, 10, [HOLE | {"net": "GND"}])
        return b.zone("GND", "B.Cu", square(5, 5, 25, 15))

    # One island over both pads; two that leave a gap at x = 15; none at all.
    assert with_fills(board(), filled(square(6, 6, 24, 14))).missing == 0
    assert with_fills(board(), filled(square(6, 6, 14.9, 14), square(15.1, 6, 24, 14))).missing == 1
    assert with_fills(board(), []).missing == 1
    # The pad's copper starts at 20 - 0.8 = 19.2 mm. Copper that stops at 19.1 misses it, a pen of 0.3 mm around the
    # edge (KiCad 5) takes it to 19.25.
    assert with_fills(board(), filled(square(6, 6, 19.1, 14))).missing == 1
    assert with_fills(board(), filled(square(6, 6, 19.1, 14), stroke=0.3)).missing == 0
    # A spoke that ends inside the pad's ring joins it, though the pad's centre is in the gap around it.
    spoke = [(6, 6), (18, 6), (18, 9.9), (19.4, 9.9), (19.4, 10.1), (18, 10.1), (18, 14), (6, 14)]
    assert with_fills(board(), filled(spoke)).missing == 0


def test_an_island_that_touches_nothing_isnt_missing():
    board = Board().footprint("J1", 10, 10, [HOLE | {"net": "GND"}]).footprint("J2", 20, 10, [HOLE | {"net": "GND"}])
    copper = with_fills(
        board.zone("GND", "B.Cu", square(5, 5, 25, 15)), filled(square(6, 6, 24, 14), square(30, 30, 40, 40))
    )
    assert (copper.missing, len(copper.groups)) == (0, 1)


def test_two_zones_join_where_a_corner_of_one_lies_in_the_other():
    def board() -> Board:
        b = Board().footprint("J1", 10, 10, [HOLE | {"net": "GND"}]).footprint("J2", 20, 10, [HOLE | {"net": "GND"}])
        return b.zone("GND", "B.Cu", square(5, 5, 16, 15)).zone("GND", "B.Cu", square(14, 7, 25, 13))

    left, right = square(5, 5, 16, 15), square(14, 7, 25, 13)
    assert with_fills(board(), filled(left), filled(right)).missing == 0
    # The same two islands in one zone: KiCad's filler never leaves two that touch, so they count as apart.
    assert with_fills(board(), filled(left, right), []).missing == 1


def test_fills_are_read_as_each_version_writes_them():
    def zone(rest: str) -> str:
        return f'(zone (net 1) (net_name "GND") {rest} (polygon (pts (xy 0 0) (xy 9 0) (xy 9 9))))'

    triangle = "(pts (xy 1 1) (xy 2.00004 1) (xy 2 2.5))"
    board = """(kicad_pcb (version {}) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "") (net 1 "GND") {})"""
    # KiCad 5: no layer of its own, and the edge is drawn with a pen as wide as the minimum thickness.
    old = f'(layer "B.Cu") (min_thickness 0.254) (filled_polygon {triangle})'
    # KiCad 6 on: one per layer; an island kept on purpose says so; two points are no area.
    new = (
        f'(layers "F.Cu" "B.Cu") (min_thickness 0.254) (filled_areas_thickness no) (filled_polygon (layer "B.Cu") '
        f'(island) {triangle}) (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 2 2)))'
    )
    for version, text, stroke in ((20171130, old, 0.254), (20221018, new, 0.0)):
        design = parse_pcb(board.format(version, zone(text)).encode(), filename="b.kicad_pcb")
        (fill,) = design.zones[0].fills
        # Kept to a tenth of a micrometre: 2.00004 is 2.0.
        assert (fill.layer, fill.stroke, fill.corners()) == ("B.Cu", stroke, [(1.0, 1.0), (2.0, 1.0), (2.0, 2.5)])


def test_a_drawing_on_copper_with_a_net_joins_like_a_track():
    def board(drawing: str) -> Board:
        b = Board().footprint("P1", 10, 10, [{"net": "A"}]).footprint("P2", 20, 10, [{"net": "A"}])
        b.items.append(drawing.replace("NET", b.net("A")))
        return b

    line = '(gr_line (start 10 10) (end 20 10) (stroke (width 0.2) (type solid)) (layer "F.Cu") NET)'
    assert nets(board(line))["A"].missing == 0
    # The same line without a net is only a picture; KiCad doesn't connect it either.
    assert nets(board(line.replace(" NET", "")))["A"].missing == 1
    # A filled rectangle over both pads joins them; its outline alone passes around them.
    rect = '(gr_rect (start 8 8) (end 22 12) (stroke (width 0.2) (type solid)) (fill {}) (layer "F.Cu") NET)'
    assert nets(board(rect.format("yes")))["A"].missing == 0
    assert nets(board(rect.format("no")))["A"].missing == 2


def test_a_design_stored_without_its_fills_says_so():
    board = Board().footprint("J1", 10, 10, [HOLE | {"net": "GND"}]).footprint("J2", 20, 10, [HOLE | {"net": "GND"}])
    board.zone("GND", "B.Cu", square(5, 5, 25, 15))
    assert with_fills(board, None).unknown
    assert not with_fills(board, []).unknown


def test_the_ratsnest_is_the_shortest_way_to_join_everything():
    # Pads at 0, 1, 3, 7 and 15 mm on a line: the gaps between neighbours, 1 + 2 + 4 + 8.
    board = Board()
    for i, x in enumerate((0, 1.5, 4, 8, 16)):
        board.footprint(f"P{i}", x, 0, [{"net": "A"}])
    lines = ratsnest(nets(board)["A"].groups)
    assert [d for d, _, _ in lines] == [1.5, 2.5, 4.0, 8.0]
    # 900 pads on a 2 mm grid: 899 lines of 2 mm, whatever ties are broken how.
    board = Board()
    for i in range(900):
        board.footprint(f"P{i}", 2 * (i % 30), 2 * (i // 30), [{"net": "A"}])
    lines = ratsnest(nets(board)["A"].groups)
    assert (len(lines), {round(d, 9) for d, _, _ in lines}) == (899, {2.0})


def test_the_ratsnest_matches_a_plain_kruskal_on_scattered_points():
    board, points = Board(), []
    for i in range(120):  # a fixed scatter: no two distances equal
        x, y = round(37.1 * math.sin(i * 12.9898) % 60, 3), round(53.7 * math.sin(i * 78.233) % 45, 3)
        points.append((x, y))
        board.footprint(f"P{i}", x, y, [{"net": "A", "size": (0.01, 0.01)}])
    root = list(range(len(points)))

    def find(i):
        while root[i] != i:
            i = root[i]
        return i

    total = 0.0
    pairs = [(math.dist(p, points[j]), i, j) for i, p in enumerate(points) for j in range(i)]
    for d, i, j in sorted(pairs):
        if find(i) != find(j):
            root[find(i)] = find(j)
            total += d
    assert sum(d for d, _, _ in ratsnest(nets(board)["A"].groups)) == pytest.approx(total)


@pytest.mark.parametrize("path", REAL, ids=lambda p: p.stem)
def test_real_boards_miss_what_kicad_says(path):
    design = parse_pcb(path.read_bytes(), filename="board.kicad_pcb")
    for name, recipe in KICAD["variants"].items():
        board = design.model_copy()
        for what, gone in taken(design, recipe).items():
            ids = {o.id for o in gone}
            setattr(board, what, [o for o in getattr(design, what) if o.id not in ids])
        missing = {net: c.missing for net, c in connectivity(board).items()}
        want = KICAD["boards"][path.stem][name]
        assert sum(missing.values()) == want["missing"], name
        assert digest(missing) == want["digest"], name
