"""Apply explicit changes to the *original* KiCad file by editing it in place.

VIA never regenerates a board from its normalized model (which deliberately leaves things out).
The patcher parses the file with source spans, finds each change's target node (by UUID, or by its
position among the parsed objects when the file has no UUIDs), and rewrites only that node's text.
Every byte outside the edited spans is preserved, including KiCad version, formatting, comments and
everything VIA doesn't model.

Supported: ``edit_component`` (and its older special cases ``move_component`` and ``rotate_component``),
``add_component`` (a copy of a footprint already on the board), ``remove_component``; ``edit_track`` and
``edit_via`` (and their special cases ``set_track_width``, ``set_track_ends``, ``move_via`` and ``set_via_size``),
``add_track``, ``add_via``, ``remove_track``, ``remove_via``; the same three for ``zone``, ``graphic`` and ``text``;
``edit_layer`` and ``set_copper_layer_count``; ``set_outline_rect`` (line or rectangle outlines made of top-level
Edge.Cuts graphics); ``fill_zones``, which changes nothing here: ``zone_fill`` puts in the copper KiCad computes for
the finished board. Anything else, or any change whose target can't be found unambiguously, is refused with a
reason, never approximated. Footprints are handled by ``footprint_edit``, tracks and vias by ``track_edit``, zones by
``zone_edit``, drawings and texts by ``drawing_edit``, and the layer table by ``layer_edit``.
"""

from __future__ import annotations

import io
import uuid
import zipfile
from bisect import bisect_left, insort
from dataclasses import dataclass, field
from typing import Any

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.drawing_edit import drawing_edits, new_drawing, new_text, text_edits
from via_pcb.footprint_edit import (
    BoardContext,
    Edit,
    after,
    copy_footprint,
    drop,
    fmt,
    footprint_edits,
    line_start,
    span,
    splice,
)  # fmt: skip
from via_pcb.layer_edit import count_edits, layer_edits, with_copper_layers
from via_pcb.models import PCBDesign
from via_pcb.parser import SExpr, atom_spans, parse_sexpr
from via_pcb.project import is_project_archive, read_project, select_project
from via_pcb.track_edit import copper_edits, new_track, new_via
from via_pcb.zone_edit import new_zone, zone_edits

SUPPORTED = {
    "move_component", "rotate_component", "edit_component", "add_component", "remove_component",
    "edit_track", "add_track", "remove_track", "set_track_width", "set_track_ends",
    "edit_via", "add_via", "remove_via", "move_via", "set_via_size", "set_outline_rect",
    "edit_zone", "add_zone", "remove_zone", "edit_graphic", "add_graphic", "remove_graphic",
    "edit_text", "add_text", "remove_text", "edit_layer", "set_copper_layer_count", "fill_zones",
}  # fmt: skip


@dataclass
class PatchResult:
    data: bytes
    applied: list[int] = field(default_factory=list)
    refused: list[tuple[int, str]] = field(default_factory=list)
    board_member: str | None = None


@dataclass
class ParsedBoard:
    """One parse of a board: its text, the tree with spans, VIA's design, and each object's node by its id."""

    text: str
    root: SExpr
    design: PCBDesign
    nodes: dict[str, SExpr]


@dataclass
class _Index:
    board: BoardContext
    root: SExpr
    design: PCBDesign
    nodes: dict[str, SExpr]
    edge_nodes: list[SExpr]
    #: UUID -> where groups and tuning patterns list it, with the blank in front.
    listed: dict[str, list[tuple[int, int]]]
    #: New objects of a kind go behind the last one of these, or else behind the last of what KiCad writes before them.
    last: dict[str, SExpr]
    #: The states of layers the board doesn't have yet: they are written together with the layers.
    new_layers: dict[str, dict[str, Any]]


#: What a kind of object is called in the file, in the order in which KiCad writes them.
_ORDER = {
    "component": {"footprint", "module"},
    "drawing": {"gr_line", "gr_arc", "gr_circle", "gr_rect", "gr_poly", "gr_curve", "gr_text", "gr_text_box"},
    "copper": {"segment", "arc", "via"},
    "zone": {"zone"},
}


def _index(parsed: ParsedBoard, changes: list[dict[str, Any]]) -> _Index:
    text, root = parsed.text, parsed.root
    kids = list(root.children())
    edges = [n for n in kids if n.name and n.name.startswith("gr_") and n.atom("layer") == "Edge.Cuts"]
    listed: dict[str, list[tuple[int, int]]] = {}
    for members in (m for g in kids if g.name in {"group", "generated"} for m in g.children("members")):
        spans = atom_spans(text, members)
        for i, member in enumerate(members.atoms()):
            listed.setdefault(member, []).append((spans[i][1], spans[i + 1][1]))
    last: dict[str, SExpr] = {}
    before = next((n for n in reversed(kids) if n.name in {"net", "setup", "layers"}), kids[-1])
    for kind, names in _ORDER.items():
        before = next((n for n in reversed(kids) if n.name in names), before)
        last[kind] = before
    return _Index(
        board=BoardContext.of(text, root, parsed.design), root=root, design=parsed.design, nodes=parsed.nodes,
        edge_nodes=edges, listed=listed, last=last, new_layers=_new_layers(parsed.design, changes),
    )  # fmt: skip


def _new_layers(design: PCBDesign, changes: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    count = next((ch["after"]["count"] for ch in changes if ch.get("kind") == "set_copper_layer_count"), None)
    if count is None:
        return {}
    try:
        new = {la.name for la in with_copper_layers(design, int(count)).layers} - {la.name for la in design.layers}
    except LookupError:  # the change itself is refused with the reason
        return {}
    named = {ch["target"]["id"]: ch["after"] for ch in changes if ch.get("kind") == "edit_layer"}
    return {name: named.get(name, {}) for name in new}


def _node(idx: _Index, what: str, tid: str, names: set[str]) -> SExpr:
    node = idx.nodes.get(tid)
    if node is None or node.name not in names:
        raise LookupError(f"{what} {tid} not found")
    return node


def _remove(text: str, idx: _Index, node: SExpr) -> list[Edit]:
    """The object goes, and so does its place in groups: they must not list something that is gone."""
    own = node.atom("uuid") or node.atom("tstamp") or ""
    return [drop(text, node), *((s, e, "") for s, e in idx.listed.get(own, []))]


def _component_edits(text: str, idx: _Index, change: dict[str, Any]) -> list[Edit]:
    kind, target, want = change["kind"], change.get("target", {}), change.get("after", {})
    source = want.get("copy_of", "") if kind == "add_component" else target.get("id", "")
    label = target.get("label") or target.get("id", "")
    node = idx.nodes.get(source)
    if node is None or node.name not in _ORDER["component"]:
        raise LookupError(f"component {label} not found")
    try:
        if kind == "add_component":
            new = copy_footprint(idx.board, node, {k: v for k, v in want.items() if k != "copy_of"}, target["id"])
            return [after(text, idx.last["component"], new)]
        if kind != "remove_component":
            return footprint_edits(idx.board, node, want)
    except LookupError as exc:
        raise LookupError(f"{label}: {exc}") from exc
    return _remove(text, idx, node)


def _copper_edits(text: str, idx: _Index, kind: str, tid: str, want: dict[str, Any]) -> list[Edit]:
    if kind in {"add_track", "add_via"}:
        write = new_track if kind == "add_track" else new_via
        return [after(text, idx.last["copper"], write(idx.board, want, tid))]
    what, names = ("via", {"via"}) if "via" in kind else ("track", {"segment", "arc"})
    node = _node(idx, what, tid, names)
    return _remove(text, idx, node) if kind.startswith("remove_") else copper_edits(idx.board, node, want)


def _pairs(points: list[Any]) -> list[tuple[float, float]]:
    return [(p.x, p.y) for p in points]


def _zone_edits(text: str, idx: _Index, kind: str, tid: str, want: dict[str, Any]) -> list[Edit]:
    if kind == "add_zone":
        return [after(text, idx.last["zone"], new_zone(idx.board, want, tid))]
    node = _node(idx, "zone", tid, {"zone"})
    if kind == "remove_zone":
        return _remove(text, idx, node)
    zone = next(z for z in idx.design.zones if z.id == tid)
    return zone_edits(idx.board, node, want, [_pairs(ring) for ring in (zone.outline, *zone.holes)])


def _drawing_edits(text: str, idx: _Index, kind: str, tid: str, want: dict[str, Any]) -> list[Edit]:
    is_text = kind.endswith("_text")
    if kind.startswith("add_"):
        write = new_text if is_text else new_drawing
        return [after(text, idx.last["drawing"], write(idx.board, want, tid))]
    names = {"gr_text"} if is_text else _ORDER["drawing"] - {"gr_text", "gr_text_box"}
    node = _node(idx, "text" if is_text else "drawing", tid, names)
    if kind.startswith("remove_"):
        return _remove(text, idx, node)
    if is_text:
        return text_edits(idx.board, node, want)
    drawings = (*idx.design.graphics, *idx.design.outline.graphics)
    old = next(g for g in drawings if g.id == tid)
    edits = drawing_edits(idx.board, node, want, _pairs(old.points))
    if ("layer" in want and want["layer"] != old.layer) and "Edge.Cuts" in (old.layer, want["layer"]):
        # The outline and the other drawings are two lists of the model. One that changes sides goes behind all
        # others in the file as in the model, so that both keep their order.
        s, e = span(node)
        return [drop(text, node), after(text, idx.last["drawing"], splice(text, edits, s, e))]
    return edits


def _edits_for(text: str, idx: _Index, change: dict[str, Any]) -> list[Edit]:
    kind = change["kind"]
    target = change.get("target", {})
    want = change.get("after", {})
    tid = target.get("id", "")
    if kind.endswith("_component"):
        return _component_edits(text, idx, change)
    if kind.endswith("_zone"):
        return _zone_edits(text, idx, kind, tid, want)
    if kind.endswith(("_graphic", "_text")):
        return _drawing_edits(text, idx, kind, tid, want)
    if "track" in kind or "via" in kind:
        return _copper_edits(text, idx, kind, tid, want)
    if kind == "fill_zones":
        return []
    if kind == "edit_layer":
        return layer_edits(idx.board, idx.root, tid, want) if tid not in idx.new_layers else []
    if kind == "set_copper_layer_count":
        return count_edits(idx.board, idx.root, idx.design, int(want["count"]), idx.new_layers)
    if kind == "set_outline_rect":
        if not idx.edge_nodes or len(idx.edge_nodes) != len(idx.design.outline.graphics):
            raise LookupError("the outline includes footprint edges or isn't made of board graphics")
        x1, y1, x2, y2 = (float(want[k]) for k in ("min_x", "min_y", "max_x", "max_y"))
        # The new outline replaces every board Edge.Cuts graphic, written in the file's own style:
        # a copy of its first rectangle, or four copies of its first line.
        first = next((n for n in idx.edge_nodes if n.name in {"gr_rect", "gr_line"}), None)
        if first is None:
            raise LookupError("the outline has no line or rectangle to use as a template")
        fs, fe = span(first)
        original = text[fs:fe]
        if first.name == "gr_rect":
            body = _sub_points(original, first, [((x1, y1), (x2, y2))])[0]
        else:
            corners = [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
            sides = [(corners[i], corners[(i + 1) % 4]) for i in range(4)]
            sep = text[line_start(text, fs) : fs]
            body = ("\n" + sep).join(_sub_points(original, first, sides))
        return [(fs, fe, body), *(drop(text, n) for n in idx.edge_nodes if n is not first)]
    raise LookupError(f"{kind} isn't supported for export")


def _new_id(old: str) -> str:
    """A fresh identifier in the same style as ``old`` (KiCad 5 tstamps are 8 hex digits)."""
    bare = old.strip('"')
    return uuid.uuid4().hex[:8].upper() if len(bare) == 8 else str(uuid.uuid4())


def _sub_points(
    original: str, node: SExpr, segments: list[tuple[tuple[float, float], tuple[float, float]]]
) -> list[str]:
    """Copies of ``original`` (a gr_line/gr_rect) with new start/end points and fresh UUIDs."""
    base = node.start  # type: ignore[attr-defined]
    start, end = node.child("start"), node.child("end")
    ident = node.child("uuid") or node.child("tstamp")
    out = []
    for (ax, ay), (bx, by) in segments:
        edits = []
        for child, (x, y) in ((start, (ax, ay)), (end, (bx, by))):
            assert child is not None
            s, e = span(child)
            edits.append((s - base, e - base, f"({child.name} {fmt(x)} {fmt(y)})"))
        if ident is not None:
            s, e = span(ident)
            old = ident.atoms()[0] if ident.atoms() else ""
            quoted = '"' if '"' in original[s - base : e - base] else ""
            edits.append((s - base, e - base, f"({ident.name} {quoted}{_new_id(old)}{quoted})"))
        piece = original
        for s, e, rep in sorted(edits, reverse=True):
            piece = piece[:s] + rep + piece[e:]
        out.append(piece)
    return out


def parse_with_spans(data: bytes) -> ParsedBoard:
    """One parse of ``data`` giving the text, the spanned tree and VIA's design built from that tree."""
    text = data.decode("utf-8")
    root = parse_sexpr(text, spans=True)
    nodes: dict[str, SExpr] = {}
    return ParsedBoard(text, root, KiCadAdapter().from_tree(root, data, "board.kicad_pcb", nodes), nodes)


def patch_board(data: bytes, changes: list[dict[str, Any]], parsed: ParsedBoard | None = None) -> PatchResult:
    """``parsed`` is VIA's parse of exactly ``data`` when the caller already has it; passing it avoids
    parsing a large board again."""
    parsed = parsed or parse_with_spans(data)
    text, idx = parsed.text, _index(parsed, changes)
    edits: list[Edit] = []
    taken: list[tuple[int, int]] = []  # sorted spans already being replaced
    result = PatchResult(data=b"")
    # The number of layers first: the others may name new ones.
    for i in sorted(range(len(changes)), key=lambda i: changes[i].get("kind") != "set_copper_layer_count"):
        change = changes[i]
        if change.get("kind") not in SUPPORTED:
            result.refused.append((i, f"{change.get('kind')} isn't supported for export"))
            continue
        try:
            new = _edits_for(text, idx, change)
        except (LookupError, KeyError, ValueError) as exc:
            result.refused.append((i, str(exc)))
            if change["kind"] == "set_copper_layer_count":
                idx.new_layers.clear()
            continue
        if any(_overlaps(taken, s, e) for s, e, _ in new):
            result.refused.append((i, "conflicts with another change to the same object"))
            continue
        for s, e, _ in new:
            insort(taken, (s, e))
        edits.extend(new)
        result.applied.append(i)
    result.data = splice(text, edits).encode("utf-8")
    result.applied.sort()
    result.refused.sort()
    return result


def _overlaps(taken: list[tuple[int, int]], s: int, e: int) -> bool:
    """Whether [s, e) meets a replaced span. ``taken`` is sorted and free of overlaps itself."""
    i = bisect_left(taken, (e, -1))  # the first span that starts at or behind e
    return i > 0 and taken[i - 1][1] > s


def replace_board_member(archive: bytes, board_name: str, board: bytes) -> bytes:
    """A copy of a project archive with only its board member replaced (order and metadata kept)."""
    zf, _ = select_project(archive)
    buf = io.BytesIO()
    with zf, zipfile.ZipFile(buf, "w") as out:
        for info in zf.infolist():
            same = info.filename.replace("\\", "/") == board_name
            out.writestr(info, board if same else zf.read(info))
    return buf.getvalue()


def board_of(data: bytes, filename: str | None) -> tuple[bytes, str | None]:
    """The board text of an upload, and its member name when it is a project archive."""
    if not is_project_archive(filename, data[:8]):
        return data, None
    files = read_project(data)
    return files.board, files.board_name


def patch_source(data: bytes, filename: str | None, changes: list[dict[str, Any]]) -> PatchResult:
    """Patch a board file, or the board inside a KiCad project archive (other members kept as they were)."""
    board, member = board_of(data, filename)
    result = patch_board(board, changes)
    if member is not None:
        result.data = replace_board_member(data, member, result.data)
        result.board_member = member
    return result
