"""Zones, drawings, texts and layers of a design: their state as a change sees it, what is allowed, and setting it.

``state_of`` gives what a change calls ``before``; ``check_*`` refuse what can't be with a readable reason
(``ValueError``, or ``LookupError`` where the file's format can't store it); ``set_*`` and ``new_*`` change the model
the way ``via_pcb`` changes the file.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from via_pcb import geometry as geo
from via_pcb.drawing_edit import check_drawing, check_text_format, v5_filled
from via_pcb.footprint_edit import V6
from via_pcb.models import Graphic, KeepoutRules, Layer, LayerKind, Point, Text, Zone
from via_pcb.zone_edit import KEEPS_FILL, check_zone_format

EDGE = "Edge.Cuts"
RULES = ("tracks", "vias", "pads", "copper_pour", "footprints")


def _corners(points: Sequence[Point]) -> list[list[float]]:
    return [[p.x, p.y] for p in points]


def _points(corners: Sequence[Sequence[float]]) -> list[Point]:
    return [Point(x=round(float(x), 6), y=round(float(y), 6)) for x, y in corners]


def zone_state(z: Zone) -> dict[str, Any]:
    rules = z.keepout_rules
    return {
        "outline": _corners(z.outline), "holes": [_corners(h) for h in z.holes], "net": z.net or "",
        "layers": list(z.layers), "name": z.name or "", "locked": z.locked, "priority": z.priority or 0,
        "clearance": z.clearance or 0.0, "min_thickness": z.min_thickness, "pad_connection": z.pad_connection,
        "thermal_gap": z.thermal_gap, "thermal_bridge": z.thermal_bridge, "islands": z.islands,
        "island_area": z.island_area or 0.0, "smoothing": z.smoothing, "smoothing_radius": z.smoothing_radius or 0.0,
        "keepout": {k: getattr(rules, k) is not False for k in RULES} if z.keepout else None,
    }  # fmt: skip


def graphic_state(g: Graphic) -> dict[str, Any]:
    now = {"points": _corners(g.points), "width": g.width, "layer": g.layer, "filled": g.filled, "net": g.net or ""}
    return {"shape": g.kind, **now, "locked": g.locked}


def text_state(t: Text) -> dict[str, Any]:
    names = ("text", "rotation", "layer", "width", "height", "thickness", "bold", "italic", "align", "valign",
             "mirrored", "locked")  # fmt: skip
    return {"x": t.position.x, "y": t.position.y, **{k: getattr(t, k) for k in names}}


def layer_state(la: Layer) -> dict[str, Any]:
    return {"user_name": la.user_name or "", "type": la.source_type, "copper": la.kind == LayerKind.COPPER}


# ----------------------------------------------------------------------------- allowed?


def _known_layer(name: str, layers: list[Layer]) -> Layer:
    layer = next((la for la in layers if la.name == name), None)
    if layer is None:
        raise ValueError(f"the board has no layer called {name}")
    return layer


def _check_ring(ring: Sequence[Sequence[float]], what: str) -> None:
    points = [(float(x), float(y)) for x, y in ring]
    if geo.crosses_itself(points):
        raise ValueError(f"{what} crosses itself")
    if geo.polygon_area(points) < 1e-6:
        raise ValueError(f"{what} has no area")


def check_rounded(obj: Zone | Graphic, a: dict[str, Any]) -> None:
    """An outline with rounded edges is known only as short lines, so it can be moved but not reshaped."""
    if not obj.arcs:
        return
    if isinstance(obj, Zone):
        old, new = [obj.outline, *obj.holes], [a.get("outline"), *(a.get("holes") or [None] * len(obj.holes))]
    else:
        old, new = [obj.points], [a.get("points")]
    pairs = zip(old, new, strict=False)
    if len(old) != len(new) or any(n is not None and geo.shift([(p.x, p.y) for p in o], n) is None for o, n in pairs):
        raise ValueError("its edges are rounded, so VIA can only move it as a whole")


#: How the copper of a zone is made.
_COPPER = {"priority", "clearance", "min_thickness", "pad_connection", "thermal_gap", "thermal_bridge", "islands",
           "island_area", "smoothing", "smoothing_radius"}  # fmt: skip


def check_zone(a: dict[str, Any], now: dict[str, Any], layers: list[Layer], nets: set[str], version: int) -> None:
    """``a`` is what a change gives a zone, ``now`` what it is before that (nothing for a new one)."""
    state = {**now, **a}
    keepout = state.get("keepout") is not None
    if now and keepout and now["keepout"] is None:
        raise ValueError("a copper zone can't become a keep-out area; draw one instead")
    check_zone_format(version, a, keepout=keepout)
    if keepout and not _COPPER.isdisjoint(a):
        raise ValueError("a keep-out area has no copper to set up")
    copper = [_known_layer(n, layers).kind == LayerKind.COPPER for n in state["layers"]]
    if len(set(state["layers"])) < len(state["layers"]):
        raise ValueError("a zone can't be on the same layer twice")
    if any(copper) and not all(copper):
        raise ValueError("a zone is either on copper layers or on other ones")
    if state.get("net"):
        if state["net"] not in nets:
            raise ValueError(f"the board has no net called {state['net']}")
        if keepout or not all(copper):
            raise ValueError("only a zone on copper can have a net")
    if "outline" in a or "holes" in a:
        _check_ring(state["outline"], "the outline")
        outline = [(float(x), float(y)) for x, y in state["outline"]]
        for hole in state.get("holes") or []:
            _check_ring(hole, "a cut-out")
            if not all(geo.inside((float(x), float(y)), outline) for x, y in hole):
                raise ValueError("a cut-out has to lie inside the outline")
    spokes = not keepout and state.get("pad_connection", "thermal") in {"thermal", "thru_hole_only"}
    if spokes and not {"min_thickness", "thermal_bridge", "pad_connection"}.isdisjoint(a):
        thin, bridge = state.get("min_thickness"), state.get("thermal_bridge")
        if thin is not None and bridge is not None and bridge < thin:
            raise ValueError("the spokes of a thermal relief can't be narrower than the zone's minimum width")


_POINTS = {"line": 2, "arc": 3, "circle": 2, "rect": 2}


def check_graphic(a: dict[str, Any], state: dict[str, Any], layers: list[Layer], nets: set[str], version: int) -> None:
    shape, points = state["shape"], [(float(x), float(y)) for x, y in state["points"]]
    check_drawing(version, shape, state["layer"], a)
    if "points" in a:
        if len(points) != _POINTS.get(shape, len(points)) or len(points) < _POINTS.get(shape, 3):
            raise ValueError(f"a {shape} can't have {len(points)} points")
        flat = {
            "line": lambda: points[0] == points[1],
            "circle": lambda: points[0] == points[1],
            "rect": lambda: points[0][0] == points[1][0] or points[0][1] == points[1][1],
            "arc": lambda: geo.circle_through(points[0], points[1], points[-1]) is None,
            "polygon": lambda: geo.polygon_area(points) < 1e-6,
        }[shape]
        if flat():
            raise ValueError(f"the {shape} has no size")
    if state["width"] == 0 and not state.get("filled"):
        raise ValueError("a drawing that isn't filled needs a line width")
    if state.get("filled") and shape in {"line", "arc"}:
        raise ValueError(f"a {shape} can't be filled")
    layer = _known_layer(state["layer"], layers)
    if state.get("net"):
        if state["net"] not in nets:
            raise ValueError(f"the board has no net called {state['net']}")
        if layer.kind != LayerKind.COPPER:
            raise ValueError("only a drawing on copper can have a net")


def check_text(a: dict[str, Any], state: dict[str, Any], layers: list[Layer], version: int) -> None:
    check_text_format(version, a)
    if not state["text"].strip():
        raise ValueError("a text can't be empty")
    if _known_layer(state["layer"], layers).name == EDGE:
        raise ValueError("a text can't be part of the board outline")


def check_layer(a: dict[str, Any], state: dict[str, Any], version: int) -> None:
    if version < V6 and "user_name" in a:
        raise ValueError("KiCad 5 names layers in every object; save the board with KiCad 6 or later first")
    if "type" in a and not state["copper"]:
        raise ValueError("only a copper layer has a type that can be changed")


# ------------------------------------------------------------------------------ setting


def set_zone(z: Zone, a: dict[str, Any]) -> None:
    if "outline" in a:
        z.outline = _points(a["outline"])
        z.area = round(geo.polygon_area([(p.x, p.y) for p in z.outline]), 6)
    if "holes" in a:
        z.holes = [_points(h) for h in a["holes"]]
    if "net" in a:
        z.net = a["net"] or None
    if "name" in a:
        z.name = a["name"] or None
    for k in ("layers", "locked", "priority", "clearance", "min_thickness", "pad_connection", "thermal_gap",
              "thermal_bridge", "islands", "island_area", "smoothing", "smoothing_radius"):  # fmt: skip
        if k in a:
            setattr(z, k, a[k])
    if "keepout" in a:
        z.keepout, z.keepout_rules = True, KeepoutRules(**a["keepout"])
    if a.keys() - KEEPS_FILL:  # its copper would come out differently now
        z.fills, z.filled = [], False


def new_zone(ident: str, a: dict[str, Any]) -> Zone:
    z = Zone(layers=[], outline=[], area=0, id=ident, uuid=ident, fills=[], clearance=0.0, min_thickness=0.25)
    if "keepout" not in a:
        z.pad_connection, z.thermal_gap, z.thermal_bridge = "thermal", 0.5, 0.5
        z.islands, z.smoothing = "always", "none"
    set_zone(z, a)
    return z


def set_graphic(g: Graphic, a: dict[str, Any], version: int) -> None:
    if "points" in a:
        g.points = _points(a["points"])
    for k in ("width", "layer", "filled", "locked"):
        if k in a:
            setattr(g, k, a[k])
    if "net" in a:
        g.net = a["net"] or None
    if version < V6:
        g.filled = v5_filled(g.kind, g.layer)


def new_graphic(ident: str, a: dict[str, Any], version: int) -> Graphic:
    g = Graphic(kind=a["shape"], layer="", points=[], id=ident, uuid=ident)
    set_graphic(g, a, version)
    return g


def set_text(t: Text, a: dict[str, Any]) -> None:
    t.position = Point(x=float(a.get("x", t.position.x)), y=float(a.get("y", t.position.y)))
    for k in a.keys() - {"x", "y"}:
        setattr(t, k, a[k])


def new_text(ident: str, a: dict[str, Any]) -> Text:
    t = Text(text="", layer="", position=Point(x=0, y=0), width=0, height=0, id=ident, uuid=ident)
    set_text(t, a)
    return t


def set_layer(la: Layer, a: dict[str, Any]) -> None:
    if "user_name" in a:
        la.user_name = a["user_name"] or None
    if "type" in a:
        la.source_type = a["type"]
