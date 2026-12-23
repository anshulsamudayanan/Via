"""The copper of a board's zones, computed by KiCad: checking it, and putting it into the file and into the model.

VIA doesn't compute fills. ``services/eda-runner`` has KiCad do it and gives, for every zone in the order of the file,
its pieces of copper: ``[layer, island, [x, y, x, y, ...]]`` with KiCad's name of the layer, whether nothing is
connected to the piece, and its corners in nanometres.
"""

from __future__ import annotations

from typing import Any, NamedTuple, TypeGuard

from via_pcb.drawing_edit import Pair, corners
from via_pcb.footprint_edit import V6, BoardContext, Edit, after, drop, line_start, span, splice
from via_pcb.layer_edit import kicad_names
from via_pcb.models import PCBDesign, ZoneFill
from via_pcb.parser import SExpr, atom_spans
from via_pcb.patch import ParsedBoard
from via_pcb.track_edit import layer_ref
from via_pcb.zone_edit import put

FARTHEST = 2_147_483_647  # nm: KiCad's coordinates have 32 bits


class Piece(NamedTuple):
    layer: str
    alone: bool
    corners: list[Pair]


def read_copper(design: PCBDesign, raw: Any) -> list[list[Piece]]:
    """What the KiCad service says, for the zones of ``design``. Raises ``ValueError`` when it doesn't fit the board."""
    if not isinstance(raw, list) or len(raw) != len(design.zones):
        raise ValueError("KiCad found other zones on this board than VIA does")
    names = kicad_names(design.layers)
    out: list[list[Piece]] = []
    for zone, pieces in zip(design.zones, raw, strict=True):
        found = []
        for piece in pieces if isinstance(pieces, list) else [None]:
            layer, alone, path = piece if isinstance(piece, list) and len(piece) == 3 else ("", False, None)
            name = names.get(layer, layer) if isinstance(layer, str) else ""
            if zone.keepout or name not in zone.layers or not _is_path(path):
                raise ValueError(f"KiCad's copper for the zone on {', '.join(zone.layers)} doesn't fit this board")
            points = [(path[i] / 1e6, path[i + 1] / 1e6) for i in range(0, len(path), 2)]
            found.append(Piece(name, bool(alone), points))
        out.append(found)
    return out


def _is_path(path: Any) -> TypeGuard[list[int]]:
    """The x and y of three corners or more."""
    whole = isinstance(path, list) and len(path) >= 6 and len(path) % 2 == 0
    return whole and all(type(v) is int and -FARTHEST <= v <= FARTHEST for v in path)


def has_pen(design: PCBDesign) -> bool:
    """KiCad 5 draws the edge of a fill with a pen as wide as the zone's minimum width, so its fills are smaller."""
    version = design.source.format_version or ""
    return version.isdigit() and int(version) < V6


def set_copper(design: PCBDesign, copper: list[list[Piece]]) -> None:
    """Give the model the copper. The counterpart of ``fill_file``."""
    pen = has_pen(design)
    for zone, pieces in zip(design.zones, copper, strict=True):
        if not zone.keepout:
            stroke = (zone.min_thickness or 0.0) if pen else 0.0
            zone.fills = [ZoneFill.of(p.layer, p.corners, stroke) for p in pieces]
            zone.filled = bool(pieces)


def fill_file(parsed: ParsedBoard, copper: list[list[Piece]]) -> bytes:
    """The board with this copper in its zones, in place of what they had, and nothing else changed."""
    ctx = BoardContext.of(parsed.text, parsed.root, parsed.design)
    edits: list[Edit] = []
    for zone, pieces in zip(parsed.design.zones, copper, strict=True):
        if not zone.keepout:
            edits += _fill(ctx, parsed.nodes[zone.id or ""], pieces)
    return splice(parsed.text, edits).encode("utf-8")


def _fill(ctx: BoardContext, node: SExpr, pieces: list[Piece]) -> list[Edit]:
    text = ctx.text
    outline = [n for n in node.children("polygon") if n.child("pts") is not None][-1]
    edits = [drop(text, n) for name in ("filled_polygon", "fill_segments") for n in node.children(name)]
    indent = text[line_start(text, span(outline)[0]) : span(outline)[0]]
    indent = indent if not indent.strip() else ""
    new = []
    for layer, alone, points in pieces:
        where = [f"(layer {layer_ref(ctx, layer)})", *(["(island)"] if alone else [])] if ctx.version >= V6 else []
        parts = [*where, corners(points, indent + "\t")]
        new.append("(filled_polygon" + "".join(f"\n{indent}\t{part}" for part in parts) + f"\n{indent})")
    if new:
        edits.append(after(text, outline, f"\n{indent}".join(new)))
    settings = node.child("fill")
    if settings is not None and settings.atoms()[:1] != ["yes"]:
        at = atom_spans(text, settings)[0][1]
        edits.append((at, at, " yes"))
    if ctx.version >= V6 and node.atom("filled_areas_thickness") != "no":  # last filled by KiCad 5
        edits += put(ctx, node, "filled_areas_thickness", "no", ("min_thickness",))
    return edits
