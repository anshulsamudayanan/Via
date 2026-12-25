"""Whether two readings of one board agree: VIA's own of a file from another tool, and VIA's of what KiCad makes of
that file when it imports it. Used by ``test_eagle.py`` and ``scripts/kicad_import.py``."""

from __future__ import annotations

import math
from collections.abc import Iterable, Iterator
from typing import Any

from via_pcb.analysis.shapes import copper_centre
from via_pcb.models import Component, Graphic, Pad, PCBDesign, Point

#: KiCad counts in nanometres, so half of one can be lost at both ends.
TOL = 2e-5


def _close(a: float, b: float) -> bool:
    return abs(a - b) <= TOL


def _same(a: Any, b: Any) -> bool:
    if isinstance(a, Point):
        return _close(a.x, b.x) and _close(a.y, b.y)
    if isinstance(a, float | int) and isinstance(b, float | int) and not isinstance(a, bool):
        return _close(a, b)
    if isinstance(a, tuple) and isinstance(b, tuple):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b, strict=True))
    return bool(a == b)


def _facts(what: str, ours: dict[str, Any], theirs: dict[str, Any]) -> Iterator[str]:
    for key, value in ours.items():
        if not _same(value, theirs[key]):
            yield f"{what}: {key} is {value}, KiCad has {theirs[key]}"


def _turn(p: Pad) -> float:
    """The angle of a pad as far as it can be seen: a rectangle looks the same after half a turn."""
    if p.shape in {"circle", "octagon"} or (p.drill and p.drill.offset is None and p.size.x == p.size.y):
        return 0.0
    return round(p.rotation % (90 if _close(p.size.x, p.size.y) else 180), 4)


def _pad(p: Pad, copper: set[str]) -> dict[str, Any]:
    layers = tuple(sorted(copper if "*.Cu" in p.layers else set(p.layers)))
    return {
        "position": p.position, "size": p.size, "shape": p.shape, "angle": _turn(p), "net": p.net, "type": p.type,
        "layers": layers, "drill": p.drill.diameter if p.drill else None, "corner": p.roundrect_ratio,
        "copper": copper_centre(p), "zones": p.zone_connection,
    }  # fmt: skip


def _shape(g: Graphic) -> tuple[Any, ...]:
    pts = [(round(p.x, 3), round(p.y, 3)) for p in g.points]
    kind, width = g.kind, round(g.width, 3)
    if g.layer == "Edge.Cuts":
        width = max(width, 0.05)  # KiCad draws an edge without a width with this one
    if g.kind == "line":
        pts = sorted(pts)
    elif g.kind == "rect":
        (x1, y1), (x2, y2) = pts
        kind, pts = "polygon", sorted([(x1, y1), (x1, y2), (x2, y1), (x2, y2)])
    elif g.kind == "arc":
        pts = [*sorted([pts[0], pts[2]]), pts[1]]
    elif g.kind == "circle":
        pts = [pts[0], (round(math.dist(pts[0], pts[1]), 3), 0.0)]
    else:
        pts = sorted(pts)
    return (kind, g.layer, width, *pts)


def compare(ours: PCBDesign, theirs: PCBDesign) -> list[str]:
    """What is different, one line each: parts, pads, nets, tracks, vias. ``drawings`` and ``texts`` have the rest."""
    copper = {la.name for la in ours.layers if la.kind == "copper"}
    out: list[str] = []
    mine = [c for c in ours.components if not c.reference.startswith("HOLE")]
    other = {c.reference: c for c in theirs.components}
    for c in mine:
        k = other.get(c.reference)
        if k is None:
            out.append(f"{c.reference}: KiCad doesn't have it")
            continue
        out += _facts(c.reference, _part(c), _part(k))
        by_number: dict[str, list[Pad]] = {}
        for p in k.pads:
            by_number.setdefault(p.number, []).append(p)
        for p in c.pads:
            if not by_number.get(p.number):
                out.append(f"{c.reference} pad {p.number}: KiCad doesn't have it")
                continue
            q = min(
                by_number[p.number], key=lambda q: math.dist((p.position.x, p.position.y), (q.position.x, q.position.y))
            )
            facts = _pad(p, copper)
            if p.type == "npth":  # there is no copper, but KiCad gives the pad a ring
                del facts["size"]
            out += _facts(f"{c.reference} pad {p.number}", facts, _pad(q, copper))
    for what in ("components", "tracks", "vias", "nets"):
        a, b = len(getattr(ours, what)), len(getattr(theirs, what))
        if a != b:
            out.append(f"{a} {what}, KiCad has {b}")

    def key(t: Any) -> tuple[Any, ...]:
        ends = sorted([(round(t.start.x, 3), round(t.start.y, 3)), (round(t.end.x, 3), round(t.end.y, 3))])
        return (t.layer, *ends)

    for t, u in zip(sorted(ours.tracks, key=key), sorted(theirs.tracks, key=key), strict=False):
        fact = [{"ends": key(x)[1:], "layer": x.layer, "width": x.width, "net": x.net, "kind": x.kind, "mid": x.mid}
                for x in (t, u)]  # fmt: skip
        out += _facts(f"track at {t.start}", *fact)

    def spot(v: Any) -> tuple[float, float]:
        return (round(v.position.x, 3), round(v.position.y, 3))

    for v, w in zip(sorted(ours.vias, key=spot), sorted(theirs.vias, key=spot), strict=False):
        fact = [{"at": x.position, "drill": x.drill, "diameter": x.diameter, "net": x.net, "kind": x.via_type,
                 "layers": tuple(x.layers)} for x in (v, w)]  # fmt: skip
        out += _facts(f"via at {v.position}", *fact)
    return out


def _part(c: Component) -> dict[str, Any]:
    return {"position": c.position, "rotation": c.rotation, "side": c.side, "value": c.value or "", "layer": c.layer}


def drawings(d: PCBDesign, layers: Iterable[str]) -> set[tuple[Any, ...]]:
    """The lines, arcs, circles and polygons of the board and its parts on these layers, however they are ordered."""
    shapes = [*d.graphics, *d.outline.graphics, *(g for c in d.components for g in c.graphics)]
    return {_shape(g) for g in shapes if g.layer in set(layers)}


def texts(d: PCBDesign, layers: Iterable[str]) -> set[tuple[Any, ...]]:
    return {(t.text, t.layer, round(t.position.x, 3), round(t.position.y, 3), t.rotation, t.align, t.valign, t.mirrored)
            for t in d.texts if t.layer in set(layers)}  # fmt: skip
