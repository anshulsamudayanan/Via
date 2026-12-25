"""Copper zones and keep-out areas in the KiCad file: changing them in place, and writing new ones.

``want`` is what ``via_opt.changes`` calls the state of a zone: ``outline`` and ``holes`` (lists of corners), ``net``,
``layers``, ``name``, ``priority``, ``clearance``, ``min_thickness``, ``pad_connection``, ``thermal_gap``,
``thermal_bridge``, ``islands``, ``island_area``, ``smoothing``, ``smoothing_radius``, ``keepout`` and ``locked``.
What it doesn't name stays as it is: hatch pattern, border style, teardrop and placement settings.

VIA doesn't compute fills: a zone whose copper would come out differently loses its fill, until ``zone_fill`` puts in
the one KiCad computed. What can't be expressed raises ``LookupError`` with a readable reason, like in
``footprint_edit``.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from via_pcb.drawing_edit import Pair, corners, moved_corners
from via_pcb.footprint_edit import V6, V8_BOOLS, BoardContext, Edit, after, drop, fmt, line_start, quote, span
from via_pcb.parser import SExpr, atom_spans
from via_pcb.track_edit import cut, layer_ref, lock_edits, net_ref, new_node

#: What a zone is called or whether it is locked doesn't change its copper; everything else does.
KEEPS_FILL = {"name", "locked"}

_CONNECT = {"thermal": "", "solid": "yes", "none": "no", "thru_hole_only": "thru_hole_only"}
_ISLANDS = {"always": 0, "never": 1, "below_area": 2}
_RULES = {
    "tracks": "tracks", "vias": "vias", "pads": "pads", "copper_pour": "copperpour", "footprints": "footprints",
}  # fmt: skip
#: Rules a KiCad 5 keep-out area has.
_V5_RULES = {"tracks", "vias", "copper_pour"}


def check_zone_format(version: int, want: dict[str, Any], *, keepout: bool) -> None:
    """Refuse what the board's KiCad version can't store. ``keepout``: whether the zone is a keep-out area."""
    if version >= V6:
        return
    later = "since KiCad 6; save the board with it first"
    if want.get("locked"):
        raise LookupError(f"zones can be locked {later}")
    if want.get("name"):
        raise LookupError(f"zones can have a name {later}")
    if want.get("islands", "always") != "always":
        raise LookupError(f"zones can keep their islands {later}")
    if any(not v and k not in _V5_RULES for k, v in (want.get("keepout") or {}).items()):
        raise LookupError(f"keep-out areas can forbid pads and footprints {later}")
    if len(want.get("layers", [])) > 1 and not keepout:
        raise LookupError(f"a zone can cover several layers {later}")


def put(ctx: BoardContext, parent: SExpr, name: str, value: str | None, behind: Sequence[str] = ()) -> list[Edit]:
    """Set the part called ``name``, or take it out. A new one goes behind the first of ``behind`` there is."""
    child = parent.child(name)
    if value is None:
        return [cut(ctx.text, child)] if child is not None else []
    new = f"({name} {value})"
    if child is not None:
        return [(*span(child), new)]
    anchor = next((c for n in behind if (c := parent.child(n)) is not None), None)
    if anchor is not None:
        return [after(ctx.text, anchor, new)]
    end = span(parent)[1] - 1
    return [(end, end, " " + new)]


def _connect(want: dict[str, Any], clearance: str, word: str) -> str:
    word = _CONNECT[want["pad_connection"]] if "pad_connection" in want else word
    clearance = fmt(want["clearance"]) if "clearance" in want else clearance
    return f"{word} (clearance {clearance})".strip()


def _keepout(ctx: BoardContext, rules: dict[str, bool]) -> str:
    named = _RULES if ctx.version >= V6 else {k: v for k, v in _RULES.items() if k in _V5_RULES}
    allowed = (f"({token} {'allowed' if rules.get(k, True) else 'not_allowed'})" for k, token in named.items())
    return " ".join(allowed)


def _layers(ctx: BoardContext, names: list[str]) -> str:
    refs = " ".join(layer_ref(ctx, n) for n in names)
    return f"(layer {refs})" if len(names) == 1 else f"(layers {refs})"


def _polygons(ctx: BoardContext, node: SExpr, want: dict[str, Any], old: list[list[Pair]]) -> list[Edit]:
    """A new outline and new cut-outs. ``old`` are the present ones, as VIA read them."""
    text = ctx.text
    nodes = [n for n in node.children("polygon") if n.child("pts") is not None]
    if not nodes:
        raise LookupError("it has no outline to change")
    rings = [want.get("outline", old[0]), *want.get("holes", old[1:])]
    new = [[(float(x), float(y)) for x, y in ring] for ring in rings]
    pts = [n.child("pts") for n in nodes]
    if any(p is not None and p.child("arc") is not None for p in pts):
        edits: list[Edit] = []
        for p, a, b in zip(pts, old, new, strict=False):
            assert p is not None
            moved = moved_corners(p, a, b)
            if moved is None or len(new) != len(old) or len(old) != len(nodes):
                raise LookupError("its outline is rounded, so VIA can only move it as a whole")
            edits += moved
        return edits
    first = nodes[0]
    indent = text[line_start(text, span(first)[0]) : span(first)[0]]
    return [
        (*span(first), _rings(new, indent if not indent.strip() else "")),
        *(drop(text, n) for n in nodes[1:]),
    ]


def _rings(rings: list[list[Pair]], indent: str) -> str:
    """The outline and its cut-outs, each a ``(polygon ...)`` of its own."""
    return f"\n{indent}".join(f"(polygon {corners(ring, indent)})" for ring in rings)


def unfilled(ctx: BoardContext, node: SExpr) -> list[Edit]:
    """Take a zone's fill away, and with it what says that it has one."""
    text = ctx.text
    edits = [drop(text, n) for name in ("filled_polygon", "fill_segments") for n in node.children(name)]
    fill = node.child("fill")
    if fill is not None and fill.atoms()[:1] == ["yes"]:
        s, e = atom_spans(text, fill)[1]
        edits.append((s - 1, e, ""))
    return edits


def zone_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any], old: list[list[Pair]]) -> list[Edit]:
    """The edits that give a zone the state ``want``. ``old``: its outline and cut-outs as VIA read them."""
    rules = node.child("keepout")
    check_zone_format(ctx.version, want, keepout=rules is not None)
    edits: list[Edit] = []
    if "outline" in want or "holes" in want:
        edits += _polygons(ctx, node, want, old)
    if "net" in want:
        edits += put(ctx, node, "net", net_ref(ctx, want["net"]))
        if node.child("net_name") is not None:
            edits += put(ctx, node, "net_name", quote(want["net"]))
    if "layers" in want:
        layers = node.child("layers") or node.child("layer")
        if layers is None:
            raise LookupError("it has no layer to change")
        edits.append((*span(layers), _layers(ctx, want["layers"])))
    if "name" in want:
        name = quote(want["name"]) if want["name"] else None
        edits += put(ctx, node, "name", name, ("uuid", "tstamp", "layers", "layer"))
    if "priority" in want:
        priority = str(want["priority"]) if want["priority"] else None
        edits += put(ctx, node, "priority", priority, ("hatch", "name", "uuid", "tstamp", "layers", "layer"))
    if "clearance" in want or "pad_connection" in want:
        connect = node.child("connect_pads")
        atoms = connect.atoms() if connect is not None else []
        now = (connect.atom("clearance") if connect is not None else None) or "0"
        value = _connect(want, now, atoms[0] if atoms else "")
        edits += put(ctx, node, "connect_pads", value, ("priority", "hatch", "layers", "layer"))
    if "min_thickness" in want:
        edits += put(ctx, node, "min_thickness", fmt(want["min_thickness"]), ("connect_pads", "hatch"))
    if "keepout" in want:
        if rules is None:
            raise LookupError("it is a copper zone; draw a keep-out area instead")
        now_allowed = {k: rules.atom(token) != "not_allowed" for k, token in _RULES.items()}
        edits.append((*span(rules), f"(keepout {_keepout(ctx, {**now_allowed, **want['keepout']})})"))
    if not _FILL.isdisjoint(want):
        edits += _fill_settings(ctx, node, want)
    if "locked" in want:
        edits += lock_edits(ctx, node, bool(want["locked"]))
    if want.keys() - KEEPS_FILL:
        edits += unfilled(ctx, node)
    return edits


_FILL = {"thermal_gap", "thermal_bridge", "islands", "island_area", "smoothing", "smoothing_radius"}


def _fill_settings(ctx: BoardContext, node: SExpr, want: dict[str, Any]) -> list[Edit]:
    fill = node.child("fill")
    if fill is None:
        raise LookupError("it has no fill settings to change")
    edits: list[Edit] = []
    if "thermal_gap" in want:
        edits += put(ctx, fill, "thermal_gap", fmt(want["thermal_gap"]))
    if "thermal_bridge" in want:
        edits += put(ctx, fill, "thermal_bridge_width", fmt(want["thermal_bridge"]), ("thermal_gap",))
    if "smoothing" in want or "smoothing_radius" in want:
        style = want.get("smoothing", fill.atom("smoothing") or "none")
        radius = want.get("smoothing_radius", fill.number("radius") or 0.0)
        flat = style == "none"
        edits += put(ctx, fill, "smoothing", None if flat else style, ("thermal_bridge_width", "thermal_gap"))
        edits += put(ctx, fill, "radius", None if flat else fmt(radius), ("smoothing", "thermal_bridge_width"))
    if ("islands" in want or "island_area" in want) and ctx.version >= V6:
        mode = _ISLANDS[want["islands"]] if "islands" in want else int(fill.number("island_removal_mode") or 0)
        area = want.get("island_area", fill.number("island_area_min") or 0.0)
        behind = ("radius", "smoothing", "thermal_bridge_width", "thermal_gap")
        edits += put(ctx, fill, "island_removal_mode", str(mode) if mode else None, behind)
        edits += put(ctx, fill, "island_area_min", fmt(area) if mode else None, ("island_removal_mode", *behind))
    return edits


def new_zone(ctx: BoardContext, want: dict[str, Any], ident: str) -> str:
    """A zone, or a keep-out area when ``want`` has ``keepout`` rules. It has no copper yet, unless ``want`` has
    ``copper``: pieces with their layer and corners."""
    check_zone_format(ctx.version, want, keepout="keepout" in want)
    net = want.get("net", "")
    parts = [f"(net {net_ref(ctx, net)})", f"(net_name {quote(net)})", _layers(ctx, want["layers"])]
    if want.get("name"):
        parts.append(f"(name {quote(want['name'])})")
    parts.append("(hatch edge 0.5)")
    if want.get("priority"):
        parts.append(f"(priority {want['priority']})")
    parts.append(f"(connect_pads {_connect({'clearance': 0, 'pad_connection': 'thermal', **want}, '0', '')})")
    parts.append(f"(min_thickness {fmt(want.get('min_thickness', 0.25))})")
    if ctx.version >= V6:
        parts.append("(filled_areas_thickness no)")
    if "keepout" in want:
        parts.append(f"(keepout {_keepout(ctx, want['keepout'])})")
    parts.append(f"(fill {_new_fill(ctx, want)})")
    indent = "\t\t" if ctx.version >= V8_BOOLS else ""
    rings = [want["outline"], *want.get("holes", [])]
    parts.append(_rings([[(float(x), float(y)) for x, y in ring] for ring in rings], indent))
    parts += [filled_polygon(ctx, layer, path, indent) for layer, path in want.get("copper", [])]
    return new_node(ctx, "zone", parts, ident, locked=bool(want.get("locked")))


def filled_polygon(ctx: BoardContext, layer: str, points: list[Pair], indent: str, *, alone: bool = False) -> str:
    """A piece of a zone's copper. ``alone``: nothing is connected to it."""
    where = [f"(layer {layer_ref(ctx, layer)})", *(["(island)"] if alone else [])] if ctx.version >= V6 else []
    parts = [*where, corners(points, indent + "\t")]
    return "(filled_polygon" + "".join(f"\n{indent}\t{part}" for part in parts) + f"\n{indent})"


def _new_fill(ctx: BoardContext, want: dict[str, Any]) -> str:
    out = ["(arc_segments 32)"] if ctx.version < V6 else []
    out += ["yes"] if want.get("copper") else []
    out += ["(mode hatch)"] if "hatch" in want else []
    out.append(f"(thermal_gap {fmt(want.get('thermal_gap', 0.5))})")
    out.append(f"(thermal_bridge_width {fmt(want.get('thermal_bridge', 0.5))})")
    if want.get("smoothing", "none") != "none":
        out += [f"(smoothing {want['smoothing']})", f"(radius {fmt(want.get('smoothing_radius', 0))})"]
    mode = _ISLANDS[want.get("islands", "always")]
    if mode:
        out += [f"(island_removal_mode {mode})", f"(island_area_min {fmt(want.get('island_area', 0))})"]
    if "hatch" in want:  # the width of its lines, and the gap between them
        line, gap = want["hatch"]
        out += [f"(hatch_thickness {fmt(line)})", f"(hatch_gap {fmt(gap)})", "(hatch_orientation 0)"]
    return " ".join(out)
