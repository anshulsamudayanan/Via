"""Drawings and texts of the board in the KiCad file: changing them in place, and writing new ones.

``want`` is what ``via_opt.changes`` calls the state of a drawing (``points`` as in ``models.Graphic``, ``width``,
``layer``, ``filled``, ``net``) or of a text (``text``, ``x``, ``y``, ``rotation``, ``layer``, ``width``, ``height``,
``thickness``, ``bold``, ``italic``, ``align``, ``valign``, ``mirrored``), plus ``locked`` for both. The board outline
is made of drawings on Edge.Cuts. Whatever else KiCad keeps on them stays as it is: line style, mask margin, font.

What can't be expressed raises ``LookupError`` with a readable reason, like in ``footprint_edit``.
"""

from __future__ import annotations

import math
from typing import Any

from via_pcb import geometry as geo
from via_pcb.footprint_edit import V6, V8_BOOLS, BoardContext, Edit, after, drop, fmt, line_start, quote, span
from via_pcb.parser import SExpr, Symbol, atom_spans
from via_pcb.track_edit import cut, layer_ref, lock_edits, net_ref, new_node

V7_STROKES = 20211229  # (stroke (width ...) (type ...)) instead of (width ...)
V7_TEXT_LOCK = 20220308  # board texts can be locked
V8_NETS = 20230730  # drawings on copper can have a net
V9_FILL = 20241129  # (fill yes) instead of (fill solid)

#: A drawing's points in the file, by the name of its node. A KiCad 5 arc is stored differently (see ``_v5_arc``).
_ENDS = {
    "gr_line": ("start", "end"), "gr_rect": ("start", "end"), "gr_circle": ("center", "end"),
    "gr_arc": ("start", "mid", "end"),
}  # fmt: skip
_NODES = {"line": "gr_line", "rect": "gr_rect", "circle": "gr_circle", "arc": "gr_arc", "polygon": "gr_poly"}
_SHAPES = {node: shape for shape, node in _NODES.items()}

Pair = tuple[float, float]


def corners(points: list[Pair], indent: str = "") -> str:
    """``(pts ...)``. Eight corners a line, because KiCad doesn't read lines of more than a million characters."""
    xy = [f"(xy {fmt(x)} {fmt(y)})" for x, y in points]
    rows = [" ".join(xy[i : i + 8]) for i in range(0, len(xy), 8)]
    return "(pts" + "".join(f"\n{indent}\t{row}" for row in rows) + f"\n{indent})"


def _place(node: SExpr) -> Pair:
    a = node.atoms()
    return float(a[0]), float(a[1])


def _all_points(pts: SExpr) -> list[SExpr]:
    """Every place a ``(pts ...)`` names: its corners, and the start, middle and end of its rounded edges."""
    return [n for item in pts.children() for n in ([item] if item.name == "xy" else item.children())]


def moved_corners(pts: SExpr, old: list[Pair], new: list[Pair]) -> list[Edit] | None:
    """The edits that move a polygon with rounded edges as a whole, or None when more than its place changes.
    ``old`` and ``new`` are its points as VIA samples them."""
    by = geo.shift(old, new)
    if by is None:
        return None
    dx, dy = by
    out = []
    for n in _all_points(pts):
        x, y = _place(n)
        out.append((*span(n), f"({n.name} {fmt(x + dx)} {fmt(y + dy)})"))
    return out


def _v5_arc(points: list[Pair]) -> tuple[Pair, Pair, float]:
    """Centre, first point and sweep: how KiCad 5 stores an arc through three points."""
    circle = geo.circle_through(points[0], points[1], points[2])
    if circle is None:
        raise LookupError("the three points of the arc are in line")
    c = circle[0]
    a0, am, a1 = (math.degrees(math.atan2(y - c[1], x - c[0])) for x, y in points)
    sweep = (a1 - a0) % 360
    return c, points[0], sweep if (am - a0) % 360 <= sweep else sweep - 360


def _fill(ctx: BoardContext, on: bool) -> str:
    words = ("yes", "no") if ctx.version >= V9_FILL else ("solid", "none")
    return f"(fill {words[0 if on else 1]})"


def v5_filled(shape: str, layer: str) -> bool:
    """KiCad 5 doesn't store whether a drawing is filled: every polygon is, unless it is the board outline."""
    return shape == "polygon" and layer != "Edge.Cuts"


def check_drawing(version: int, shape: str, layer: str, want: dict[str, Any]) -> None:
    """Refuse what the board's KiCad version can't store. ``shape`` is a ``models.Graphic.kind``, and ``layer`` the
    one the drawing is on afterwards."""
    if version < V6 and shape == "rect":
        raise LookupError("KiCad 5 has no rectangles; draw four lines")
    if version < V6 and "filled" in want and want["filled"] != v5_filled(shape, layer):
        raise LookupError("KiCad 5 fills every polygon and nothing else")
    if version < V6 and want.get("locked"):
        raise LookupError("drawings can be locked since KiCad 6; save the board with it first")
    if version < V8_NETS and want.get("net"):
        raise LookupError("drawings can have a net since KiCad 8; save the board with it first")


def drawing_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any], old: list[Pair]) -> list[Edit]:
    """The edits that give a drawing the state ``want``. ``old`` are its points as VIA read them."""
    text, name = ctx.text, node.name or ""
    check_drawing(ctx.version, _SHAPES.get(name, ""), want.get("layer", node.atom("layer")) or "", want)
    edits: list[Edit] = []
    if "points" in want:
        points = [(float(x), float(y)) for x, y in want["points"]]
        pts = node.child("pts")
        if pts is not None:
            moved = moved_corners(pts, old, points) if pts.child("arc") is not None else None
            if pts.child("arc") is not None and moved is None:
                raise LookupError("its edges are rounded, so VIA can only move it as a whole")
            indent = text[line_start(text, span(pts)[0]) : span(pts)[0]]
            edits += moved or [(*span(pts), corners(points, indent if not indent.strip() else ""))]
        elif name == "gr_arc" and node.child("mid") is None:
            centre, start, sweep = _v5_arc(points)
            values = (fmt(centre[0]), fmt(centre[1])), (fmt(start[0]), fmt(start[1])), (fmt(sweep),)
            for part, value in zip(("start", "end", "angle"), values, strict=True):
                edits.append((*span(_part(node, part)), f"({part} {' '.join(value)})"))
        else:
            for part, (x, y) in zip(_ENDS[name], points, strict=True):
                part = part if part != "center" or node.child(part) is not None else "start"
                edits.append((*span(_part(node, part)), f"({part} {fmt(x)} {fmt(y)})"))
    if "width" in want:
        stroke = node.child("stroke")
        edits.append((*span(_part(stroke if stroke is not None else node, "width")), f"(width {fmt(want['width'])})"))
    if "filled" in want:
        fill = node.child("fill")
        new = _fill(ctx, want["filled"])
        behind = node.child("stroke") or node.child("width")
        if fill is not None:
            edits.append((*span(fill), new))
        elif behind is not None and ctx.version >= V6:
            edits.append(after(text, behind, new))
    layer = node.child("layer")
    if "layer" in want:
        if layer is None:
            raise LookupError("its solder mask is open, so VIA can't move it to another layer")
        edits.append((*span(layer), f"(layer {layer_ref(ctx, want['layer'])})"))
    if "net" in want:
        net = node.child("net")
        if want["net"]:
            new, behind = f"(net {net_ref(ctx, want['net'])})", layer or node.child("layers") or node
            edits.append((*span(net), new) if net is not None else after(text, behind, new))
        elif net is not None:
            edits.append(cut(text, net))
    if "locked" in want:
        edits += lock_edits(ctx, node, bool(want["locked"]))
    return edits


def _part(node: SExpr, name: str) -> SExpr:
    child = node.child(name)
    if child is None:
        raise LookupError(f"it has no ({name} ...)")
    return child


def new_drawing(ctx: BoardContext, want: dict[str, Any], ident: str) -> str:
    name = _NODES[want["shape"]]
    check_drawing(ctx.version, want["shape"], want["layer"], want)
    points = [(float(x), float(y)) for x, y in want["points"]]
    if name == "gr_poly":
        parts = [corners(points, "\t\t" if ctx.version >= V8_BOOLS else "")]
    elif name == "gr_arc" and ctx.version < V6:
        centre, start, sweep = _v5_arc(points)
        parts = [f"(start {fmt(centre[0])} {fmt(centre[1])})", f"(end {fmt(start[0])} {fmt(start[1])})"]
        parts.append(f"(angle {fmt(sweep)})")
    else:
        parts = [f"({part} {fmt(x)} {fmt(y)})" for part, (x, y) in zip(_ENDS[name], points, strict=True)]
    width, layer = f"(width {fmt(want['width'])})", f"(layer {layer_ref(ctx, want['layer'])})"
    if ctx.version >= V7_STROKES:
        parts.append(f"(stroke {width} (type solid))")
    else:
        parts += [layer, width]
    if ctx.version >= V6 and name in {"gr_poly", "gr_rect", "gr_circle"}:
        parts.append(_fill(ctx, bool(want.get("filled"))))
    if ctx.version >= V7_STROKES:
        parts.append(layer)
    if want.get("net"):
        parts.append(f"(net {net_ref(ctx, want['net'])})")
    return new_node(ctx, name, parts, ident, locked=bool(want.get("locked")))


# ----------------------------------------------------------------------------- texts


def _justify(align: str, valign: str, mirrored: bool) -> str:
    words = [w for w in (align, valign) if w != "center"] + (["mirror"] if mirrored else [])
    return f"(justify {' '.join(words)})" if words else ""


def _effects(ctx: BoardContext, state: dict[str, Any], face: str) -> str:
    """Size and style of a text. KiCad writes the height first."""
    font = [*([face] if face else []), f"(size {fmt(state['height'])} {fmt(state['width'])})"]
    if state.get("thickness") is not None:
        font.append(f"(thickness {fmt(state['thickness'])})")
    font += [f"({w} yes)" if ctx.version >= V8_BOOLS else w for w in ("bold", "italic") if state.get(w)]
    justify = _justify(state.get("align", "center"), state.get("valign", "center"), bool(state.get("mirrored")))
    return f"(effects (font {' '.join(font)}){' ' + justify if justify else ''})"


def check_text_format(version: int, want: dict[str, Any]) -> None:
    """Refuse what the board's KiCad version can't store."""
    if version < V7_TEXT_LOCK and want.get("locked"):
        raise LookupError("texts can be locked since KiCad 7; save the board with it first")


def text_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any]) -> list[Edit]:
    """The edits that give a text the state ``want``. What isn't named stays."""
    text = ctx.text
    check_text_format(ctx.version, want)
    edits: list[Edit] = []
    if "text" in want:
        spans = atom_spans(text, node)
        words = [(a, sp) for a, sp in zip([a for a in node if not isinstance(a, SExpr)], spans, strict=True)][1:]
        at = next((sp for a, sp in words if not (isinstance(a, Symbol) and a == "locked")), None)
        if at is None:
            raise LookupError("it has no text to change")
        edits.append((*at, quote(want["text"])))
    if not {"x", "y", "rotation"}.isdisjoint(want):
        at_node = _part(node, "at")
        a = at_node.atoms()
        angle = fmt(want["rotation"]) if "rotation" in want else a[2] if len(a) > 2 else "0"
        x, y = (fmt(want[k]) if k in want else a[i] for i, k in enumerate(("x", "y")))
        keep = ctx.version >= V8_BOOLS or float(angle) != 0
        edits.append((*span(at_node), f"(at {x} {y}{' ' + angle if keep else ''})"))
    if "layer" in want:
        layer = _part(node, "layer")
        rest = "".join(f" {a}" for a in layer.atoms()[1:])  # "knockout"
        edits.append((*span(layer), f"(layer {layer_ref(ctx, want['layer'])}{rest})"))
    if not _STYLE.isdisjoint(want):
        edits += _style_edits(ctx, node, want)
    if "locked" in want:
        edits += lock_edits(ctx, node, bool(want["locked"]))
    if want.keys() - {"locked"}:  # glyphs of an outline font, cached where they were; KiCad draws them again
        edits += [drop(text, cache) for cache in node.children("render_cache")]
    return edits


_STYLE = {"width", "height", "thickness", "bold", "italic", "align", "valign", "mirrored"}


def _style_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any]) -> list[Edit]:
    text = ctx.text
    effects = node.child("effects")
    font = effects.child("font") if effects is not None else None
    if effects is None or font is None:
        raise LookupError("it has no (effects (font ...)) to change")
    edits: list[Edit] = []
    size = font.child("size")
    if size is None or len(size.atoms()) < 2:
        raise LookupError("it has no size to change")
    if "height" in want or "width" in want:
        h, w = (fmt(want[k]) if k in want else size.atoms()[i] for i, k in enumerate(("height", "width")))
        edits.append((*span(size), f"(size {h} {w})"))
    if "thickness" in want:
        old, new = font.child("thickness"), f"(thickness {fmt(want['thickness'])})"
        edits.append((*span(old), new) if old is not None else after(text, size, new))
    for word in ("bold", "italic"):
        if word not in want:
            continue
        child = font.child(word)
        bare = [sp for sp in atom_spans(text, font)[1:] if text[sp[0] : sp[1]] == word]
        now = bool(bare) or (child is not None and child.atoms()[:1] == ["yes"])
        if want[word] == now:
            continue
        if now:
            edits += [cut(text, child)] if child is not None else [(s - 1, e, "") for s, e in bare]
        elif child is not None:
            edits.append((*span(child), f"({word} yes)"))
        else:
            end = span(font)[1] - 1
            edits.append((end, end, f" ({word} yes)" if ctx.version >= V8_BOOLS else f" {word}"))
    if not {"align", "valign", "mirrored"}.isdisjoint(want):
        justify = effects.child("justify")
        words = justify.atoms() if justify is not None else []
        align = want.get("align", next((w for w in words if w in {"left", "right"}), "center"))
        valign = want.get("valign", next((w for w in words if w in {"top", "bottom"}), "center"))
        new = _justify(align, valign, bool(want.get("mirrored", "mirror" in words)))
        if justify is not None:
            edits.append((*span(justify), new) if new else cut(text, justify))
        elif new:
            edits.append(after(text, font, new))
    return edits


def new_text(ctx: BoardContext, want: dict[str, Any], ident: str) -> str:
    check_text_format(ctx.version, want)
    angle = want.get("rotation", 0)
    turned = f" {fmt(angle)}" if angle or ctx.version >= V8_BOOLS else ""
    parts = [f"(at {fmt(want['x'])} {fmt(want['y'])}{turned})", f"(layer {layer_ref(ctx, want['layer'])})"]
    node = new_node(ctx, "gr_text", parts, ident, locked=bool(want.get("locked")), text=quote(want["text"]))
    effects = _effects(ctx, want, f"(face {quote(want['font'])})" if want.get("font") else "")
    return node[:-1].rstrip() + (f"\n\t\t{effects}\n\t)" if ctx.version >= V8_BOOLS else f" {effects})")
