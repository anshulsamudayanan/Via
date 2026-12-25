"""Tracks and vias in the KiCad file: changing them in place, and writing new ones.

``want`` is what ``via_opt.changes`` calls the state of a track (``start``, ``end``, ``width``, ``layer``) or of a
via (``x``, ``y``, ``diameter``, ``drill``), plus ``net`` (empty for none) and ``locked`` for both. Whatever else
KiCad keeps on them stays as it is: solder mask, teardrops, unused layers, tenting.

What can't be expressed raises ``LookupError`` with a readable reason, like in ``footprint_edit``.
"""

from __future__ import annotations

import re
from typing import Any

from via_pcb.footprint_edit import V6, V8_BOOLS, BoardContext, Edit, drop, fmt, line_start, quote, span
from via_pcb.parser import SExpr, Symbol, atom_spans

#: The bit of a KiCad 5 track's ``(status ...)`` that locks it (TRACK_LOCKED).
V5_LOCKED = 0x40000


def layer_ref(ctx: BoardContext, name: str) -> str:
    return quote(name) if ctx.version >= V6 or re.search(r'[\s()"]', name) else name


def net_ref(ctx: BoardContext, name: str) -> str:
    if not ctx.net_codes:  # nets are stored by name
        return quote(name)
    code = ctx.net_codes.get(name) if name else 0
    if code is None:
        raise LookupError(f"the board has no net called {name}")
    return str(code)


def is_locked(node: SExpr) -> bool:
    """KiCad 5: a bit of the status; 6 and 7: a bare ``locked``; 8 and later: ``(locked yes)``."""
    status = node.atom("status")
    if status is not None and re.fullmatch(r"[0-9A-Fa-f]+", status) and int(status, 16) & V5_LOCKED:
        return True
    child = node.child("locked")
    bare = any(isinstance(a, Symbol) and a == "locked" for a in node)  # not a text that reads "locked"
    return bare or (child is not None and child.atoms()[:1] in ([], ["yes"]))


def cut(text: str, node: SExpr) -> Edit:
    """Remove a node together with the blank in front of it, or with its line."""
    s, e, _ = drop(text, node)
    return (s - 1 if text[s - 1] == " " else s, e, "")


def lock_edits(ctx: BoardContext, node: SExpr, on: bool) -> list[Edit]:
    if on == is_locked(node):
        return []
    text = ctx.text
    status, child = node.child("status"), node.child("locked")
    if ctx.version < V6:
        bits = int(status.atoms()[0], 16) ^ V5_LOCKED if status is not None else V5_LOCKED
        if status is not None:
            return [(*span(status), f"(status {bits:X})")] if bits else [cut(text, status)]
        end = span(node)[1] - 1
        return [(end, end, f" (status {bits:X})")]
    if not on:
        out = [cut(text, child)] if child is not None else []
        bare = [sp for sp in atom_spans(text, node)[1:] if text[sp[0] : sp[1]] == "locked"]
        return out + [(s - 1, e, "") for s, e in bare]
    if child is not None:
        return [(*span(child), "(locked yes)")]
    if ctx.version < V8_BOOLS:
        end = atom_spans(text, node)[0][1]
        return [(end, end, " locked")]
    behind = node.child("layer") or node.child("layers") or node.child("net")
    assert behind is not None
    s = span(behind)[0]
    indent = text[line_start(text, s) : s]
    return [(s, s, "(locked yes)" + ("\n" + indent if not indent.strip() else " "))]


def copper_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any]) -> list[Edit]:
    """The edits that give a track or a via the state ``want``. What isn't named stays."""
    edits: list[Edit] = []

    def put(name: str, value: str) -> None:
        child = node.child(name)
        if child is None:
            raise LookupError(f"it has no ({name} ...)")
        edits.append((*span(child), f"({name} {value})"))

    for name in ("start", "end"):
        if name in want:
            if node.name != "segment":
                raise LookupError("only straight tracks can have their ends moved")
            put(name, f"{fmt(want[name]['x'])} {fmt(want[name]['y'])}")
    if "width" in want:
        put("width", fmt(want["width"]))
    if "layer" in want:
        if node.child("layer") is None:
            raise LookupError("its solder mask is open, so VIA can't move it to another layer")
        put("layer", layer_ref(ctx, want["layer"]))
    if "x" in want or "y" in want:
        x, y = (node.child("at") or node).atoms()[:2]
        put("at", f"{fmt(want.get('x', x))} {fmt(want.get('y', y))}")
    if ("diameter" in want or "drill" in want) and node.child("padstack") is not None:
        raise LookupError("this via has a different size per layer, which VIA can't edit")
    if "diameter" in want:
        put("size", fmt(want["diameter"]))
    if "drill" in want:
        if node.child("drill") is not None:
            put("drill", fmt(want["drill"]))
        else:  # KiCad 5 leaves out a drill that is its net class's
            size = node.child("size")
            if size is None:
                raise LookupError("it has no (size ...)")
            end = span(size)[1]
            edits.append((end, end, f" (drill {fmt(want['drill'])})"))
    if "net" in want:
        put("net", net_ref(ctx, want["net"]))
    if "locked" in want:
        edits += lock_edits(ctx, node, bool(want["locked"]))
    return edits


def new_node(ctx: BoardContext, name: str, parts: list[str], ident: str, *, locked: bool, text: str = "") -> str:
    """An object of its own in the style of the board's KiCad version. ``text`` is what a text says."""
    text = f" {text}" if text else ""
    if ctx.version >= V8_BOOLS:
        lock = ["(locked yes)"] if locked else []
        return "\n\t\t".join([f"({name}{text}", *parts, *lock, f'(uuid "{ident}")']) + "\n\t)"
    if ctx.version >= V6:
        return " ".join([f"({name}{' locked' if locked else ''}{text}", *parts, f"(tstamp {ident})"]) + ")"
    parts = [*parts, f"(tstamp {ident.replace('-', '')[:8].upper()})", *([f"(status {V5_LOCKED:X})"] if locked else [])]
    return " ".join([f"({name}{text}", *parts]) + ")"


def new_track(ctx: BoardContext, want: dict[str, Any], ident: str) -> str:
    start, mid, end = want["start"], want.get("mid"), want["end"]
    parts = [
        f"(start {fmt(start['x'])} {fmt(start['y'])})",
        *([f"(mid {fmt(mid['x'])} {fmt(mid['y'])})"] if mid else []), f"(end {fmt(end['x'])} {fmt(end['y'])})",
        f"(width {fmt(want['width'])})", f"(layer {layer_ref(ctx, want['layer'])})",
        f"(net {net_ref(ctx, want.get('net', ''))})",
    ]  # fmt: skip
    return new_node(ctx, "arc" if mid else "segment", parts, ident, locked=bool(want.get("locked")))


def new_via(ctx: BoardContext, want: dict[str, Any], ident: str) -> str:
    copper = want.get("layers") or list(ctx.flip.copper)
    if len(copper) < 2:
        raise LookupError("a via needs a board with two copper layers")
    kind = want.get("type", "through")
    parts = [
        f"(at {fmt(want['x'])} {fmt(want['y'])})", f"(size {fmt(want['diameter'])})", f"(drill {fmt(want['drill'])})",
        f"(layers {layer_ref(ctx, copper[0])} {layer_ref(ctx, copper[-1])})",
        f"(net {net_ref(ctx, want.get('net', ''))})",
    ]  # fmt: skip
    return new_node(ctx, "via" if kind == "through" else f"via {kind}", parts, ident, locked=bool(want.get("locked")))
