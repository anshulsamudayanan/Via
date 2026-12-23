"""Which copper of a net hangs together, and what is missing, by the rules KiCad uses.

From KiCad 9's ``connectivity_algo.cpp`` and ``connectivity_data.cpp``:

* Pads, tracks, vias, copper drawings and every island of a filled zone are pieces of copper. Two pieces of the
  same net join where their shapes meet on a common layer. Copper without a net is left out.
* Two islands join only when they belong to different zones and a corner of one lies in the other.
* Pads with the same number aren't joined: nobody can tell from the board what a part does inside.
* ``n`` groups are ``n - 1`` missing connections. An island that touches nothing isn't one of the groups.

``apps/web/lib/studio/connectivity.ts`` does the same in the browser while a board is being edited; both are held
to KiCad's own counts by ``tests/engineering/fixtures/kicad_connectivity.json``.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field

from via_pcb.analysis.shapes import (
    Grid,
    Owner,
    Shape,
    Vec,
    boxes_within,
    copper_order,
    copper_shapes,
    core_distance,
    outline_segments,
)
from via_pcb.models import Graphic, PCBDesign

#: One nanometre, KiCad's unit: shapes that share an edge touch, a circle that only grazes one doesn't.
_NM = 1e-6


@dataclass(slots=True)
class Piece:
    """One object that carries current."""

    owner: Owner
    #: Where a connection to it is drawn from: a pad's or via's centre, a track's ends, an island's corners.
    anchors: list[Vec]
    shapes: list[Shape] = field(default_factory=list)
    areas: list[Area] = field(default_factory=list)


@dataclass(slots=True)
class NetCopper:
    """The copper of one net, largest group first."""

    groups: list[list[Piece]]
    #: A zone of the net is filled, but this design doesn't record with what: more may be joined than ``groups`` says.
    unknown: bool = False

    @property
    def missing(self) -> int:
        return max(0, len(self.groups) - 1)


class Area:
    """A filled polygon with many corners, its edges sorted into strips so a question only looks at a few."""

    STRIP = 0.5

    def __init__(self, layer: str, corners: list[Vec], radius: float = 0.0) -> None:
        self.layer = layer
        self.corners = corners
        self.radius = radius
        xs, ys = [p[0] for p in corners], [p[1] for p in corners]
        self.bbox = (min(xs) - radius, min(ys) - radius, max(xs) + radius, max(ys) + radius)
        self._strips: dict[int, list[tuple[Vec, Vec]]] = defaultdict(list)
        a = corners[-1]
        for b in corners:
            for i in range(math.floor(min(a[1], b[1]) / self.STRIP), math.floor(max(a[1], b[1]) / self.STRIP) + 1):
                self._strips[i].append((a, b))
            a = b

    def contains(self, p: Vec) -> bool:
        x, y = p
        inside = False
        for (ax, ay), (bx, by) in self._strips.get(math.floor(y / self.STRIP), ()):
            if (ay > y) != (by > y) and x < (bx - ax) * (y - ay) / (by - ay) + ax:
                inside = not inside
        return inside

    def touches(self, shape: Shape) -> bool:
        if not boxes_within(self.bbox, shape.bbox, 0.0):
            return False
        if any(self.contains(p) for p in shape.core):
            return True
        reach = shape.radius + self.radius
        x1, y1, x2, y2 = shape.bbox
        r = self.radius
        for i in range(math.floor((y1 - r) / self.STRIP), math.floor((y2 + r) / self.STRIP) + 1):
            for a, b in self._strips.get(i, ()):
                if min(a[0], b[0]) - r > x2 or max(a[0], b[0]) + r < x1:
                    continue
                if _meet(core_distance(shape.core, (a, b)), reach):
                    return True
        return False


def _meet(core: float, reach: float) -> bool:
    return core < reach or core <= _NM


def _joined(a: Piece, b: Piece) -> bool:
    for s in a.shapes:
        for t in b.shapes:
            if s.layer != t.layer or not boxes_within(s.bbox, t.bbox, 0.0):
                continue
            if _meet(core_distance(s.core, t.core), s.radius + t.radius):
                return True
    if any(area.layer == s.layer and area.touches(s) for area in a.areas for s in b.shapes):
        return True
    if any(area.layer == s.layer and area.touches(s) for area in b.areas for s in a.shapes):
        return True
    if a.owner is b.owner:  # islands of one zone
        return False
    return any(
        x.layer == y.layer
        and boxes_within(x.bbox, y.bbox, 0.0)
        and (any(y.contains(p) for p in x.corners) or any(x.contains(p) for p in y.corners))
        for x in a.areas
        for y in b.areas
    )


def _drawing(graphic: Graphic, owner: Owner) -> Piece:
    points = [(p.x, p.y) for p in graphic.points]
    radius = graphic.width / 2
    shapes = [Shape(edge, radius, graphic.layer, graphic.net, owner) for edge in outline_segments([graphic])]
    areas = []
    if graphic.filled and graphic.kind == "circle":
        shapes = [Shape((points[0],), math.dist(*points[:2]) + radius, graphic.layer, graphic.net, owner)]
    elif graphic.filled and shapes:
        areas = [Area(graphic.layer, [s.core[0] for s in shapes], radius)]
    return Piece(owner, points, shapes, areas)


def pieces_by_net(design: PCBDesign, shapes: Iterable[Shape] | None = None) -> dict[str, list[Piece]]:
    """Every piece of copper with a net. ``shapes`` are the design's ``copper_shapes`` when already made."""
    copper = set(copper_order(design))
    by_owner: dict[int, Piece] = {}
    out: dict[str, list[Piece]] = defaultdict(list)
    for shape in copper_shapes(design) if shapes is None else shapes:
        if shape.net is None:
            continue
        piece = by_owner.get(id(shape.owner))
        if piece is None:
            piece = by_owner[id(shape.owner)] = Piece(shape.owner, [])
            out[shape.net].append(piece)
        piece.shapes.append(shape)
    anchors: dict[tuple[str, str], list[Vec]] = {}
    for c in design.components:
        for p in c.pads:
            anchors["pad", p.id or f"{c.reference}/{p.number}"] = [(p.position.x, p.position.y)]
    for t in design.tracks:
        anchors["track", t.id or ""] = [(t.start.x, t.start.y), (t.end.x, t.end.y)]
    for v in design.vias:
        anchors["via", v.id or ""] = [(v.position.x, v.position.y)]
    for piece in by_owner.values():
        piece.anchors = anchors[piece.owner.kind, piece.owner.id]
    for i, g in enumerate(design.graphics):
        if g.net and g.layer in copper:
            out[g.net].append(_drawing(g, Owner("drawing", str(i), f"Drawing on {g.layer} [{g.net}]")))
    for z in design.zones:
        if not z.net or z.keepout:
            continue
        owner = Owner("zone", z.id or "", z.name or f"Zone [{z.net}]")
        for fill in z.fills or ():
            if fill.layer in copper:
                corners = fill.corners()
                out[z.net].append(Piece(owner, corners, areas=[Area(fill.layer, corners, fill.stroke / 2)]))
    return out


def _groups(pieces: list[Piece]) -> list[list[Piece]]:
    parent = list(range(len(pieces)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    grid = Grid(cell=2.0)
    areas = [i for i, p in enumerate(pieces) if p.areas]
    for i, piece in enumerate(pieces):
        boxes = [s.bbox for s in piece.shapes]
        near = {j for box in boxes for j in grid.query(box)}
        near.update(j for j in areas if j < i or not piece.areas)
        for j in sorted(near):
            if j != i and find(i) != find(j) and _joined(piece, pieces[j]):
                parent[find(i)] = find(j)
        for box in boxes:
            grid.insert(i, box)
    groups: dict[int, list[Piece]] = {}
    for i, piece in enumerate(pieces):
        groups.setdefault(find(i), []).append(piece)
    # An island that touches nothing was kept on purpose: KiCad doesn't call it unconnected either.
    kept = [g for g in groups.values() if len(g) > 1 or g[0].owner.kind != "zone"]
    return sorted(kept, key=len, reverse=True)


def connectivity(design: PCBDesign, shapes: Iterable[Shape] | None = None) -> dict[str, NetCopper]:
    """The copper of every net that has any."""
    out = {net: NetCopper(_groups(pieces)) for net, pieces in pieces_by_net(design, shapes).items()}
    for z in design.zones:
        if z.net and z.filled and z.fills is None:
            out.setdefault(z.net, NetCopper([])).unknown = True
    return out


def ratsnest(groups: list[list[Piece]]) -> list[tuple[float, Vec, Vec]]:
    """The shortest set of straight lines that would join ``groups``, shortest first (a minimum spanning tree).

    Borůvka's algorithm: every group but the largest looks for its nearest neighbour, they merge, and so on. A grid
    answers "nearest", so a power net with thousands of pads takes a moment, not minutes.
    """
    # Every place once: where a track ends, the next one begins.
    nodes = list(dict.fromkeys((p, i) for i, group in enumerate(groups) for piece in group for p in piece.anchors))
    if len(groups) < 2:
        return []
    xs, ys = [p[0] for p, _ in nodes], [p[1] for p, _ in nodes]
    x0, y0 = min(xs), min(ys)
    span = max(max(xs) - x0, max(ys) - y0, 1e-3)
    n = max(1, math.ceil(math.sqrt(len(nodes))))
    cell = span / n
    cells: dict[tuple[int, int], list[int]] = defaultdict(list)
    for k, ((x, y), _) in enumerate(nodes):
        cells[int((x - x0) / cell), int((y - y0) / cell)].append(k)
    tree = [g for _, g in nodes]  # which tree each node belongs to by now
    members: dict[int, list[int]] = defaultdict(list)
    for k, g in enumerate(tree):
        members[g].append(k)
    out: list[tuple[float, Vec, Vec]] = []
    while len(members) > 1:
        largest = max(members, key=lambda g: (len(members[g]), -g))
        for g in sorted(members):
            if g == largest or g not in members or len(members) == 1:
                continue
            best = (math.inf, -1, -1)
            for k in members[g]:
                (x, y), _ = nodes[k]
                cx, cy = int((x - x0) / cell), int((y - y0) / cell)
                for ring in range(n + 2):
                    if (ring - 1) * cell > best[0]:
                        break
                    for i in range(cx - ring, cx + ring + 1):
                        step = 1 if abs(i - cx) == ring else 2 * ring
                        for j in range(cy - ring, cy + ring + 1, step or 1):
                            for m in cells.get((i, j), ()):
                                if tree[m] != g:
                                    d = math.dist(nodes[k][0], nodes[m][0])
                                    if d < best[0]:
                                        best = (d, k, m)
            d, k, m = best
            out.append((d, nodes[k][0], nodes[m][0]))
            other = tree[m]
            small, big = (g, other) if len(members[g]) <= len(members[other]) else (other, g)
            for node in members[small]:
                tree[node] = big
            members[big].extend(members.pop(small))
            if largest == small:
                largest = big
    return sorted(out)
