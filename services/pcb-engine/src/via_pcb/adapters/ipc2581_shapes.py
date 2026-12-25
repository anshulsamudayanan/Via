"""The shapes of IPC-2581 files: where they are placed, what they enclose, and how the model draws them.

IPC-2581 has some twenty primitives (``RectRound``, ``Contour``, ``Polyline``...) that stand in a dictionary or in
place, inside each other, each with a turn, a mirror image and a scale of its own. Here they all become a
:class:`Form`, in millimetres, with a :class:`Place` that takes its points to the board.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from itertools import pairwise

from via_pcb import geometry as geo
from via_pcb.adapters.common import InvalidObjectError, angle, number, point
from via_pcb.models import Graphic
from via_pcb.parser import XMLNode

#: A line of corners. A step that is an arc also has the point halfway: (x, y, mid x, mid y).
Step = tuple[float, ...]
Path = list[Step]

#: How far the short lines that stand for an arc may be from it, as KiCad's own "maximum error", in mm.
ARC_ERROR = 0.005
#: Two points closer than this are the same one, in mm. Exporters write four to six decimals.
SAME = 0.002
#: How far apart two sizes can be that were the same before they were written in inches with four decimals, in mm.
ROUNDED = 0.01


def yes(node: XMLNode, name: str, default: bool = False) -> bool:
    raw = node.attrs.get(name)
    return default if raw is None else raw.strip().lower() in {"true", "1"}


@dataclass(frozen=True, slots=True)
class Place:
    """Takes a point to another frame, both with Y up: turned, mirrored and scaled by (a, b, c, d), then moved."""

    x: float = 0.0
    y: float = 0.0
    a: float = 1.0
    b: float = 0.0
    c: float = 0.0
    d: float = 1.0

    @staticmethod
    def of(node: XMLNode, unit: float, mirror_first: bool) -> Iterator[Place]:
        """Where the ``Xform`` and the ``Location`` in an element put what is in it. There is one place per location.

        The standard turns first and mirrors then. KiCad does it the other way round: ``mirror_first``.
        """
        a, b, c, d, ox, oy = 1.0, 0.0, 0.0, 1.0, 0.0, 0.0
        if (xform := node.child("Xform")) is not None and xform.attrs:
            turn = math.radians(number(xform, "rotation", 0.0))
            scale = number(xform, "scale", 1.0)
            cos, sin = math.cos(turn) * scale, math.sin(turn) * scale
            a, b, c, d = cos, -sin, sin, cos
            if yes(xform, "mirror"):
                a, b, c, d = (-cos, -sin, -sin, cos) if mirror_first else (-cos, sin, sin, cos)
            dx, dy = number(xform, "xOffset", 0.0) * unit, number(xform, "yOffset", 0.0) * unit
            ox, oy = a * dx + b * dy, c * dx + d * dy
        spots = [n for n in node.children if n.tag == "Location"]
        for x, y in [(number(n, "x"), number(n, "y")) for n in spots] or [(0.0, 0.0)]:
            yield Place(x * unit + ox, y * unit + oy, a, b, c, d)

    def to(self, x: float, y: float) -> geo.Vec:
        return (self.a * x + self.b * y + self.x, self.c * x + self.d * y + self.y)

    def at(self, x: float, y: float) -> geo.Vec:
        """A point in the model's coordinates, where Y points down."""
        px, py = self.to(x, y)
        return (px, 0.0 - py)  # 0.0 so that it is never -0.0

    def inside(self, outer: Place) -> Place:
        """This place, when its frame is itself placed by ``outer``."""
        o, s = outer, self
        x, y = o.to(s.x, s.y)
        return Place(x, y, o.a * s.a + o.b * s.c, o.a * s.b + o.b * s.d, o.c * s.a + o.d * s.c, o.c * s.b + o.d * s.d)

    @property
    def scale(self) -> float:
        return math.hypot(self.a, self.c)

    @property
    def mirrored(self) -> bool:
        return self.a * self.d - self.b * self.c < 0

    @property
    def turn(self) -> float:
        """The angle, seen from above the board, of a shape whose left side is as its right side."""
        return angle(math.degrees(math.atan2(self.c, self.a)) - (180 if self.mirrored else 0))


HERE = Place()


@dataclass(slots=True)
class Form:
    """One shape. ``kind`` is as for pads in the model, or "stroke" (an open line) or "area" (any closed one)."""

    kind: str
    place: Place = HERE
    size: geo.Vec = (0.0, 0.0)
    #: Of a round corner, or how much of it is cut off.
    corner: float = 0.0
    #: The line itself, or the edge of the area and then its cut-outs, in the shape's own frame.
    paths: list[Path] = field(default_factory=list)
    #: Of the pen that draws the line, or goes along the edge.
    width: float = 0.0
    filled: bool = True
    hatched: bool = False

    def edges(self) -> list[Path]:
        """The edge of a closed shape and its cut-outs."""
        w, h = self.size
        if self.kind == "circle":
            return [rounded(w, w, w / 2)]
        if self.kind == "octagon":
            return [regular(8, w / math.cos(math.pi / 8), math.pi / 8)]
        if self.kind in {"oval", "rect", "roundrect"}:
            return [rounded(w, h, min(w, h) / 2 if self.kind == "oval" else self.corner)]
        return self.paths

    def rings(self) -> tuple[list[list[geo.Vec]], bool]:
        """The same on the board, with arcs as short lines, and whether there were any."""
        paths = self.edges()
        rings = [[self.place.at(*p) for p in flat(path)] for path in paths]
        return [open_ring(r) for r in rings], any(len(s) > 2 for path in paths for s in path)

    def box(self) -> tuple[geo.Vec, geo.Vec]:
        """The middle and the size of the shape in its own frame."""
        if self.kind not in {"area", "chamfered_rect"}:
            return (0.0, 0.0), self.size
        corners = flat(self.paths[0])
        xs, ys = [p[0] for p in corners], [p[1] for p in corners]
        return ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2), (max(xs) - min(xs), max(ys) - min(ys))


# --------------------------------------------------------------------------- lines


def arc_steps(a: geo.Vec, b: geo.Vec, centre: geo.Vec, clockwise: bool) -> Path:
    """The step, or for a full circle the two steps, from ``a`` around ``centre`` to ``b``."""
    start = math.atan2(a[1] - centre[1], a[0] - centre[0])
    end = math.atan2(b[1] - centre[1], b[0] - centre[0])
    r = (geo.distance(a, centre) + geo.distance(b, centre)) / 2

    def on(turn: float) -> geo.Vec:
        return (centre[0] + r * math.cos(start + turn), centre[1] + r * math.sin(start + turn))

    if geo.distance(a, b) < 1e-9:
        way = -math.pi if clockwise else math.pi
        half = on(way)
        return [(*half, *on(way / 2)), (*b, *on(way * 3 / 2))]
    sweep = -((start - end) % (2 * math.pi)) if clockwise else (end - start) % (2 * math.pi)
    return [(*b, *on(sweep / 2))]


def fold_path(node: XMLNode) -> None:
    """Keep the corners of a ``Polygon``, ``Cutout`` or ``Polyline`` instead of an element for each: files with poured
    copper have hundreds of thousands. What is wrong with one is kept too, for when the shape is used."""
    path: Path = []
    rest: list[XMLNode] = []
    try:
        for step in node.children:
            if step.tag not in {"PolyBegin", "PolyStepSegment", "PolyStepCurve"}:
                rest.append(step)
                continue
            to = (number(step, "x"), number(step, "y"))
            if step.tag == "PolyStepCurve" and path:
                centre = (number(step, "centerX"), number(step, "centerY"))
                path += arc_steps((path[-1][0], path[-1][1]), to, centre, yes(step, "clockwise"))
            else:
                path.append(to)
        node.data = path
    except InvalidObjectError as exc:
        node.data = f"line {step.line}: {exc}"
    node.children = rest


def path_of(node: XMLNode, unit: float) -> Path:
    path = node.data
    if not isinstance(path, list):
        raise InvalidObjectError(str(path))
    if len(path) < 2:
        raise InvalidObjectError("it has fewer than two corners")
    return path if unit == 1 else [tuple(v * unit for v in s) for s in path]


def flat(path: Path) -> list[geo.Vec]:
    """The corners of a path, with its arcs as short lines."""
    out: list[geo.Vec] = [(path[0][0], path[0][1])]
    for step in path[1:]:
        to = (step[0], step[1])
        if len(step) == 4:
            mid = (step[2], step[3])
            circle = geo.circle_through(out[-1], mid, to)
            r = circle[1] if circle else 0.0
            most = 2 * math.degrees(math.acos(1 - ARC_ERROR / r)) if r > ARC_ERROR else 90.0
            out += geo.sample_arc(out[-1], mid, to, most)[1:]
        else:
            out.append(to)
    return out


def open_ring(ring: list[geo.Vec]) -> list[geo.Vec]:
    """A closed line without its last corner, when that is the first one again."""
    return ring[:-1] if len(ring) > 1 and geo.distance(ring[0], ring[-1]) < 1e-6 else ring


def rounded(w: float, h: float, r: float, *, cut: bool = False, corners: str = "1111") -> Path:
    """The edge of a rectangle around (0, 0). ``corners`` says which are rounded, or cut off straight: lower right,
    upper right, upper left, lower left."""
    r = min(r, w / 2, h / 2)
    path: Path = []
    for (sx, sy), treated in zip(((1, -1), (1, 1), (-1, 1), (-1, -1)), corners, strict=True):
        x, y = sx * w / 2, sy * h / 2
        if treated == "0" or r <= 0:
            path.append((x, y))
            continue
        # Counter-clockwise: the lower right and upper left corners are reached along x, the others along y.
        first, last = (x - sx * r, y), (x, y - sy * r)
        if sx == sy:
            first, last = last, first
        if not path or geo.distance((path[-1][0], path[-1][1]), first) > 1e-9:
            path.append(first)
        middle = r * (1 - math.sqrt(0.5))
        path.append(last if cut else (*last, x - sx * middle, y - sy * middle))
    if geo.distance((path[0][0], path[0][1]), (path[-1][0], path[-1][1])) > 1e-9:
        path.append((path[0][0], path[0][1]))
    return path


def regular(n: int, across: float, start: float = math.pi / 2) -> Path:
    """A polygon with ``n`` equal sides, ``across`` being the distance between opposite corners."""
    turns = [start + 2 * math.pi * i / n for i in range(n + 1)]
    return [(across / 2 * math.cos(t), across / 2 * math.sin(t)) for t in turns]


# --------------------------------------------------------------------------- rings


def loops_of(ring: list[geo.Vec]) -> list[list[geo.Vec]]:
    """The edge of an area and its cut-outs, which hang on it by slits. The largest is the outside."""
    n = len(ring)
    edges = {(ring[i], ring[(i + 1) % n]) for i in range(n)}
    loops: list[list[geo.Vec]] = []
    stack: list[tuple[list[geo.Vec], tuple[geo.Vec, geo.Vec] | None]] = [([], None)]
    for i in range(n):
        a, b = ring[i], ring[(i + 1) % n]
        if a == b:
            continue
        loop, back = stack[-1]
        if back == (a, b):  # the other side of the slit that led here
            stack.pop()
            loops.append(loop)
        elif (b, a) in edges:
            loop.append(a)
            stack.append(([], (b, a)))
        else:
            loop.append(a)
    loops += [loop for loop, _ in stack]
    clean = ([p for i, p in enumerate(loop) if p != loop[i - 1]] for loop in loops)
    return sorted((loop for loop in clean if len(loop) > 2), key=geo.polygon_area, reverse=True)


def outer_edge(ring: list[geo.Vec]) -> list[geo.Vec]:
    """The outside of an area whose cut-outs hang on its edge by slits, as KiCad writes poured copper."""
    return next(iter(loops_of(ring)), ring)


def slit(outer: list[geo.Vec], cutouts: Sequence[list[geo.Vec]]) -> list[geo.Vec]:
    """One closed line around an area with cut-outs: each hangs by a slit on what is to the left of it.

    The rings must not cross. Edges are sorted into strips, so that a plane with thousands of cut-outs takes a moment.
    """
    holes = [_wound(h, clockwise=True) for h in cutouts if len(h) > 2]
    if not holes:
        return outer
    rings = [_wound(outer, clockwise=False)]
    for h in holes:
        first = min(range(len(h)), key=lambda i: h[i])
        rings.append(h[first:] + h[:first])
    ys = [y for _, y in rings[0]]
    strip = max((max(ys) - min(ys)) / max(16, len(rings)), 1e-6)
    strips: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for r, ring in enumerate(rings):
        for i, (_, y1) in enumerate(ring):
            y2 = ring[(i + 1) % len(ring)][1]
            for s in range(math.floor(min(y1, y2) / strip), math.floor(max(y1, y2) / strip) + 1):
                strips[s].append((r, i))

    #: ring -> its edge -> the cut-outs that hang on it: where along the edge, the point there and the ring
    hanging: dict[int, dict[int, list[tuple[float, geo.Vec, int]]]] = defaultdict(lambda: defaultdict(list))
    for r, ring in enumerate(rings[1:], 1):
        x, y = ring[0]
        found: tuple[float, int, int] | None = None
        for other, i in strips[math.floor(y / strip)]:
            (x1, y1), (x2, y2) = rings[other][i], rings[other][(i + 1) % len(rings[other])]
            if other == r or (y1 > y) == (y2 > y):
                continue
            hit = (x2 - x1) * (y - y1) / (y2 - y1) + x1
            if hit <= x and (found is None or hit > found[0]):
                found = (hit, other, i)
        if found is None:  # a cut-out that isn't inside; it can't take anything away
            continue
        hit, other, i = found
        a = rings[other][i]
        hanging[other][i].append((geo.distance(a, (hit, y)), (hit, y), r))

    out: list[geo.Vec] = []
    todo: list[Iterator[geo.Vec | int]] = [_walk(rings[0], hanging[0])]
    while todo:
        step = next(todo[-1], None)
        if step is None:
            todo.pop()
        elif isinstance(step, int):
            todo.append(_walk([*rings[step], rings[step][0]], hanging[step]))
        else:
            out.append(step)
    return out


def _wound(ring: list[geo.Vec], *, clockwise: bool) -> list[geo.Vec]:
    twice = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, [*ring[1:], ring[0]], strict=True))
    return ring[::-1] if (twice < 0) != clockwise else ring


def _walk(ring: list[geo.Vec], hanging: dict[int, list[tuple[float, geo.Vec, int]]]) -> Iterator[geo.Vec | int]:
    for i, corner in enumerate(ring):
        yield corner
        for _, spot, other in sorted(hanging.get(i, ())):
            yield spot
            yield other
            yield spot


def obround(form: Form) -> tuple[geo.Vec, float, float, float] | None:
    """The middle, length, width and angle on the board of a slot with round ends, or None for any other shape."""
    if form.kind == "circle":
        d = form.size[0] * form.place.scale
        return form.place.at(0, 0), d, d, 0.0
    if form.kind == "stroke":
        if len(form.paths[0]) != 2 or len(form.paths[0][1]) != 2 or form.width <= 0:
            return None
        a, b = (form.place.at(*p) for p in form.paths[0])
        width = form.width * form.place.scale
        turn = angle(-math.degrees(math.atan2(b[1] - a[1], b[0] - a[0])))
        return ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), geo.distance(a, b) + width, width, turn
    ring = form.rings()[0][0]
    # The two corners farthest apart are at the ends, or, for a slot that is almost round, anywhere: try the
    # directions of a few candidates and keep the one that encloses the ring most tightly.
    cx, cy = sum(p[0] for p in ring) / len(ring), sum(p[1] for p in ring) / len(ring)
    far = max(ring, key=lambda p: geo.distance(p, (cx, cy)))
    far = max(ring, key=lambda p: geo.distance(p, far))
    sides = zip(ring, [*ring[1:], ring[0]], strict=True)
    longest = max(sides, key=lambda s: geo.distance(*s))
    best: tuple[float, float, float, geo.Vec] | None = None
    ways = [
        math.atan2(far[1] - cy, far[0] - cx),
        math.atan2(longest[1][1] - longest[0][1], longest[1][0] - longest[0][0]),
    ]
    for way in ways:
        c, s = math.cos(way), math.sin(way)
        along, across = [p[0] * c + p[1] * s for p in ring], [p[1] * c - p[0] * s for p in ring]
        length, width = max(along) - min(along), max(across) - min(across)
        if best is None or length * width < best[0] * best[1]:
            u, v = (max(along) + min(along)) / 2, (max(across) + min(across)) / 2
            best = (length, width, way, (u * c - v * s, u * s + v * c))
    assert best is not None
    length, width, way, middle = best
    if width > length:
        length, width, way = width, length, way + math.pi / 2
    area = (length - width) * width + math.pi / 4 * width * width
    if width <= 0 or abs(geo.polygon_area(ring) - area) > 0.02 * area:
        return None
    return middle, length, width, angle(-math.degrees(way))


# --------------------------------------------------------------------------- drawings


def anchor(form: Form) -> tuple[geo.Vec, geo.Vec]:
    """The middle and the size, in the shape's own frame, of a rectangle that is copper all over: what a pad of any
    shape is in the model. It is around the shape's origin if there is room, or else where there is most."""
    (mx, my), (w, h) = form.box()
    rings = [open_ring(flat(path)) for path in form.paths]
    edges = [
        ((ax / w * 2, ay / h * 2), (bx / w * 2, by / h * 2))
        for ring in rings
        for (ax, ay), (bx, by) in zip(ring, [*ring[1:], ring[0]], strict=True)
    ]

    def room(x: float, y: float) -> float:
        """How much of the shape's own size fits around a point."""
        x, y = x / w * 2, y / h * 2
        inside, least = False, math.inf
        for (ax, ay), (bx, by) in edges:
            ax, ay, bx, by = ax - x, ay - y, bx - x, by - y
            if (ay > 0) != (by > 0) and ax + ay * (bx - ax) / (ay - by) > 0:
                inside = not inside
            dx, dy = bx - ax, by - ay
            # The larger of |x| and |y| is least at an end, on an axis or on a diagonal.
            turns = [(-ax, dx), (-ay, dy), (ay - ax, dx - dy), (-ay - ax, dx + dy)]
            for t in (0.0, 1.0, *(n / d for n, d in turns if d and 0 < n / d < 1)):
                least = min(least, max(abs(ax + t * dx), abs(ay + t * dy)))
        return least if inside else 0.0

    steps = [i / 6 - 1 for i in range(1, 12)]
    spots = [(mx, my), *((mx + w / 2 * i, my + h / 2 * j) for i in steps for j in steps)]
    best = max(spots, key=lambda spot: round(room(*spot), 9))
    if room(0.0, 0.0) >= room(*best) / 2:
        best = (0.0, 0.0)
    part = room(*best)
    if part <= 0:  # too thin everywhere to find a place in it
        return (mx, my), (w, h)
    return best, (w * part, h * part)


def plain(form: Form) -> Form:
    """A circle, rectangle or oval around its own origin that is given as an outline, as Allegro does, by its name."""
    path = form.paths[0] if len(form.paths) == 1 else []
    corners = [(s[0], s[1]) for s in path]
    if form.kind == "area" and len(path) == 3 and len(path[1]) == len(path[2]) == 4:  # two halves of a circle
        r = [math.hypot(*p) for p in (*corners, *(s[2:] for s in path[1:]))]
        opposite = geo.distance(path[1][2:], path[2][2:]) if max(r) - min(r) < SAME else 0.0
        if opposite > 2 * r[0] - SAME and geo.distance(corners[0], corners[2]) < SAME:
            return replace(form, kind="circle", size=(2 * r[0], 2 * r[0]), paths=[])
    if form.kind != "area" or len(path) != 5 or geo.distance(corners[0], corners[4]) > SAME:
        return form
    x, y = max(abs(p[0]) for p in corners), max(abs(p[1]) for p in corners)
    if x <= SAME or y <= SAME or any(abs(abs(px) - x) > SAME or abs(abs(py) - y) > SAME for px, py in corners):
        return form
    if len({(px > 0, py > 0) for px, py in corners}) < 4:
        return form
    round_ = [i for i, s in enumerate(path) if len(s) > 2]
    if not round_:
        return replace(form, kind="rect", size=(2 * x, 2 * y), paths=[])
    if len(round_) != 2 or round_[1] - round_[0] != 2:
        return form
    # Two ends that are half circles: the middle of each is as far out as the end is wide.
    ends = [path[i] for i in round_]
    if all(abs(e[3]) < SAME and abs(abs(e[2]) - x - y) < 2 * SAME for e in ends) and ends[0][2] * ends[1][2] < 0:
        return replace(form, kind="oval", size=(2 * (x + y), 2 * y), paths=[])
    if all(abs(e[2]) < SAME and abs(abs(e[3]) - x - y) < 2 * SAME for e in ends) and ends[0][3] * ends[1][3] < 0:
        return replace(form, kind="oval", size=(2 * x, 2 * (x + y)), paths=[])
    return form


def merged(forms: Iterable[Form]) -> Iterator[Form]:
    """KiCad writes a filled shape with a line around it as two: the area, and then its edge again. One is enough."""
    last: Form | None = None
    for form in forms:
        if (
            last is not None
            and last.filled
            and not form.filled
            and last.width == 0
            and (form.kind, form.place, form.size, form.paths) == (last.kind, last.place, last.size, last.paths)
        ):
            last = replace(last, width=form.width)
            continue
        if last is not None:
            yield last
        last = form
    if last is not None:
        yield last


def strokes(form: Form) -> Iterator[tuple[geo.Vec, geo.Vec | None, geo.Vec]]:
    """The straight lines and arcs of a line: start, the middle of an arc, end."""
    path = form.paths[0]
    for a, b in pairwise(path):
        start, end = form.place.at(a[0], a[1]), form.place.at(b[0], b[1])
        if geo.distance(start, end) > 1e-9:
            yield start, form.place.at(b[2], b[3]) if len(b) == 4 else None, end


def drawing(form: Form, layer: str, net: str | None = None) -> Iterator[Graphic]:
    """What the model has for a shape on a layer."""
    width = round(form.width * form.place.scale, 6)
    closed = form.kind == "stroke" and len(form.paths[0]) > 3 and form.paths[0][0][:2] == form.paths[0][-1][:2]
    if form.kind == "stroke" and not (closed and all(len(s) == 2 for s in form.paths[0])):
        for start, mid, end in strokes(form):
            points = [point(start), point(mid), point(end)] if mid else [point(start), point(end)]
            yield Graphic(kind="arc" if mid else "line", layer=layer, width=width, points=points, net=net)
        return
    if form.kind == "circle":
        r = form.size[0] / 2
        points = [point(form.place.at(0, 0)), point(form.place.at(r, 0))]
        yield Graphic(kind="circle", layer=layer, width=width, points=points, filled=form.filled, net=net)
        return
    if form.kind == "stroke":
        form = replace(form, kind="area", filled=False)
    rings, arcs = form.rings()
    if form.kind == "rect" and abs((form.place.turn + 45) % 90 - 45) < 1e-9:
        points = [point(rings[0][0]), point(rings[0][2])]
        yield Graphic(kind="rect", layer=layer, width=width, points=points, filled=form.filled, net=net)
        return
    if form.filled and len(rings) > 1:
        whole = [point(p) for p in slit(rings[0], rings[1:])]
        yield Graphic(kind="polygon", layer=layer, points=whole, filled=True, net=net, arcs=arcs)
        if not width:
            return
        form = replace(form, filled=False)
    for ring in rings:
        points = [point(p) for p in ring]
        yield Graphic(kind="polygon", layer=layer, width=width, points=points, filled=form.filled, net=net, arcs=arcs)
