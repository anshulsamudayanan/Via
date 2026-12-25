"""Export accepted changes by patching the original KiCad file, then prove the patch is right.

``via_pcb.patch`` edits only the target nodes' text. Here the patched board is parsed again and
compared with ``apply(original, changes)``: every changed object must match what the change says,
and every other object must be exactly as it was: parts, tracks, vias, zones with their copper,
drawings, texts, layers and stackup. Any mismatch fails the export; VIA never hands out a file it
hasn't verified.

The copper of zones comes afterwards, from KiCad: ``export_changes`` says whether the finished board
needs it, and ``fill_board`` puts it in, verified in the same way.
"""

from __future__ import annotations

import gc
import math
from array import array
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple

from via_opt.changes import Change, ChangeKind, apply, moves_copper, own_edges, poured
from via_pcb import geometry as geo
from via_pcb.adapters import parse_pcb
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.convert import kicad_files, to_kicad
from via_pcb.layer_edit import still_named
from via_pcb.models import Component, Graphic, LayerKind, Pad, ParseWarning, PCBDesign, Point, Text, Zone
from via_pcb.patch import parse_with_spans, patch_board, replace_board_member
from via_pcb.project import ProjectFiles, is_project_archive, read_project
from via_pcb.zone_edit import KEEPS_FILL
from via_pcb.zone_fill import fill_file, has_pen, read_copper, set_copper

TOL = 1e-4  # mm: patched numbers are written with 6 decimals


class ExportVerificationError(ValueError):
    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems[:5]))
        self.problems = problems


@dataclass
class ExportResult:
    data: bytes
    board: bytes
    applied: list[int] = field(default_factory=list)
    refused: list[tuple[int, str]] = field(default_factory=list)
    board_member: str | None = None
    #: Whether KiCad has to fill the zones now: "yes", "no", or "ask" when it would have to guess the rules for that.
    fill: str = "no"
    #: Where the clearances come from: "project" (its .kicad_pro), "board" (KiCad 5), or "defaults" (KiCad's own).
    rules: str = "defaults"
    #: The ids of the zones, in the order of the file.
    zones: list[str] = field(default_factory=list)


def _near(a: float, b: float) -> bool:
    return math.isclose(a, b, abs_tol=TOL)


def _angle_near(a: float, b: float) -> bool:
    d = (a - b) % 360
    return min(d, 360 - d) < 1e-3


class PadDigest(NamedTuple):
    number: str
    x: float
    y: float
    rotation: float
    net: str | None
    layers: frozenset[str]
    #: What its copper and its hole look like.
    form: tuple[object, ...]


class PartDigest(NamedTuple):
    """One component. ``facts`` has to be equal; the numbers may differ by a rounding."""

    facts: dict[str, object]
    x: float
    y: float
    rotation: float
    pads: tuple[PadDigest, ...]
    #: Every drawing's points, one after the other (a rectangle as its four corners).
    drawing: array[float]


def _form(p: Pad) -> tuple[object, ...]:
    sizes = [p.size.x, p.size.y, p.roundrect_ratio, p.clearance, p.solder_mask_margin, p.solder_paste_margin]
    if p.drill is not None:
        offset = p.drill.offset or Point(x=0.0, y=0.0)
        sizes += [p.drill.diameter, p.drill.slot_length, offset.x, offset.y]
    return (p.type, p.shape, p.zone_connection, *(None if v is None else round(v, 4) + 0.0 for v in sizes))


def _part(c: Component, shared: Callable[[list[str]], frozenset[str]]) -> PartDigest:
    drawing = array("d")
    for g in c.graphics:
        pts = g.points
        if g.kind == "rect":
            a, b = pts
            pts = [a, Point(x=b.x, y=a.y), b, Point(x=a.x, y=b.y)]
        for q in pts:
            drawing.extend((q.x, q.y))
    facts = {
        "reference": c.reference, "value": c.value or "", "side": str(c.side), "layer": c.layer, "locked": c.locked,
        "attributes": sorted(c.attributes), "fields": sorted(c.properties.items()), "footprint": c.footprint,
        "drawing layers": [g.layer for g in c.graphics],
    }  # fmt: skip
    pads = tuple(
        PadDigest(p.number, p.position.x, p.position.y, p.rotation, p.net, shared(p.layers), _form(p))
        for p in c.pads
    )  # fmt: skip
    return PartDigest(facts, c.position.x, c.position.y, c.rotation, pads, drawing)


class ShapeDigest(NamedTuple):
    """A drawing, a text or a zone. ``facts`` has to be equal; the numbers may differ by a rounding."""

    name: str
    facts: tuple[object, ...]
    numbers: array[float]


def _numbers(values: Iterable[float | None], points: Iterable[Point] = ()) -> array[float]:
    out = array("d", (-1.0 if v is None else v for v in values))
    for p in points:
        out.extend((p.x, p.y))
    return out


def _drawing(g: Graphic) -> ShapeDigest:
    points = g.points
    if g.kind == "arc":  # three points say which arc it is, but not where on it the second one lies
        a, b, c = ((p.x, p.y) for p in points)
        points = [Point(x=x, y=y) for x, y in geo.sample_arc(a, b, c, max_step_deg=360)]
    return ShapeDigest(
        f"drawing {g.id}", (g.kind, g.layer, g.filled, g.net, g.locked, g.arcs), _numbers([g.width], points)
    )


def _text(t: Text) -> ShapeDigest:
    facts = (t.text, t.layer, t.bold, t.italic, t.align, t.valign, t.mirrored, t.font, t.locked)
    return ShapeDigest(
        f"text {t.text!r}", (*facts, round(t.rotation, 4) % 360),
        _numbers([t.width, t.height, t.thickness], [t.position]),
    )  # fmt: skip


def _zone(z: Zone, shared: Callable[[list[str]], frozenset[str]]) -> ShapeDigest:
    rules = z.keepout_rules
    allowed = [getattr(rules, k) is not False for k in type(rules).model_fields] if rules is not None else []
    copper = b"".join(array("q", f.path).tobytes() + f"{f.layer}{f.stroke}".encode() for f in z.fills or [])
    facts = (
        z.net, shared(z.layers), z.name, z.locked, z.priority or 0, z.keepout, tuple(allowed), z.pad_connection,
        z.islands, z.smoothing, z.hatched, z.filled, z.arcs, tuple(len(h) for h in z.holes), hash(copper),
    )  # fmt: skip
    # The file has these two only where they mean something.
    area = z.island_area if z.islands == "below_area" else None
    radius = z.smoothing_radius if z.smoothing not in {None, "none"} else None
    settings = [z.clearance, z.min_thickness, z.thermal_gap, z.thermal_bridge, area, radius]
    return ShapeDigest(
        f"zone {z.name or z.net or z.id}",
        facts,
        _numbers(settings, [p for ring in (z.outline, *z.holes) for p in ring]),
    )


@dataclass
class Digest:
    """What verification compares: far smaller than the design on large boards."""

    counts: tuple[int, ...]
    components: list[PartDigest]
    tracks: list[tuple[str, float, float, float, float, float, str, str | None, bool]]
    vias: list[tuple[str, float, float, float, float, str | None, frozenset[str], bool]]
    outline: tuple[tuple[float, float, float, float] | None, bool]
    #: The board's own drawings on Edge.Cuts, or None after ``set_outline_rect``, which replaces them all.
    edges: list[ShapeDigest] | None
    drawings: list[ShapeDigest]
    texts: list[ShapeDigest]
    zones: list[ShapeDigest]
    layers: list[tuple[object, ...]]
    stackup: list[tuple[object, ...]]


def digest(d: PCBDesign, added: frozenset[str] = frozenset()) -> Digest:
    """``added`` are copper layers the board gets: what goes through the whole board is on them too, but not
    every object says so (KiCad writes ``*.Cu`` or lists the layers)."""
    bb = d.outline.bbox
    copper = [la.name for la in d.layers if la.kind == LayerKind.COPPER]
    outer = {copper[0], copper[-1]} if copper else set()
    layer_sets: dict[tuple[str, ...], frozenset[str]] = {}

    def shared(names: list[str]) -> frozenset[str]:  # boards have few distinct ones
        key = tuple(names)
        if key not in layer_sets:
            layer_sets[key] = frozenset(names) - (added if outer <= set(names) else frozenset())
        return layer_sets[key]

    edges = own_edges(d)

    return Digest(
        counts=(len(d.components), len(d.tracks), len(d.vias), len(d.nets)),
        components=[_part(c, shared) for c in d.components],
        tracks=[
            (t.id or "", t.width, t.start.x, t.start.y, t.end.x, t.end.y, t.layer, t.net, t.locked) for t in d.tracks
        ],
        vias=[
            (v.id or "", v.position.x, v.position.y, v.diameter, v.drill, v.net, shared(v.layers), v.locked)
            for v in d.vias
        ],
        outline=((bb.min_x, bb.min_y, bb.max_x, bb.max_y) if bb else None, d.outline.closed),
        edges=[_drawing(g) for g in edges] if all(g.id for g in edges) else None,
        drawings=[_drawing(g) for g in d.graphics],
        texts=[_text(t) for t in d.texts],
        zones=[_zone(z, shared) for z in d.zones],
        layers=[(la.name, la.index, la.kind, la.side, la.source_type, la.user_name or None) for la in d.layers],
        stackup=[tuple(la.model_dump().values()) for la in d.stackup.layers] if d.stackup is not None else [],
    )  # fmt: skip


def _part_differences(e: PartDigest, a: PartDigest) -> list[str]:
    name = str(e.facts["reference"] or e.facts["footprint"])
    out = [f"{name} {k} {a.facts[k]!r} != {v!r}" for k, v in e.facts.items() if a.facts[k] != v]
    if not (_near(e.x, a.x) and _near(e.y, a.y)):
        out.append(f"{name} position ({a.x}, {a.y}) != ({e.x}, {e.y})")
    if not _angle_near(e.rotation, a.rotation):
        out.append(f"{name} rotation {a.rotation} != {e.rotation}")
    if len(e.pads) != len(a.pads):
        return [*out, f"{name} has {len(a.pads)} pads instead of {len(e.pads)}"]
    for ep, ap in zip(e.pads, a.pads, strict=True):
        same_place = _near(ep.x, ap.x) and _near(ep.y, ap.y) and _angle_near(ep.rotation, ap.rotation)
        if not same_place or (ep.number, ep.net, ep.layers, ep.form) != (ap.number, ap.net, ap.layers, ap.form):
            out.append(f"{name} pad {ep.number} {ap} != {ep}")
    if len(e.drawing) != len(a.drawing) or not all(map(_near, e.drawing, a.drawing)):
        out.append(f"{name} drawing differs")
    return out


def _shape_differences(what: str, expected: list[ShapeDigest], actual: list[ShapeDigest]) -> list[str]:
    if len(expected) != len(actual):
        return [f"{len(actual)} {what} instead of {len(expected)}"]
    return [
        f"{e.name} differs"
        for e, a in zip(expected, actual, strict=True)
        if e.facts != a.facts or len(e.numbers) != len(a.numbers) or not all(map(_near, e.numbers, a.numbers))
    ]


def compare(expected: PCBDesign | Digest, actual: PCBDesign | Digest) -> list[str]:
    """Differences between the design a change set should produce and the one the patch produced."""
    e = expected if isinstance(expected, Digest) else digest(expected)
    a = actual if isinstance(actual, Digest) else digest(actual)
    names = ("components", "tracks", "vias", "nets")
    problems = [f"{n} count changed" for n, x, y in zip(names, e.counts, a.counts, strict=True) if x != y]
    if problems:
        return problems
    for ec, ac in zip(e.components, a.components, strict=True):
        problems += _part_differences(ec, ac)
    for et, at in zip(e.tracks, a.tracks, strict=True):
        if not all(_near(x, y) for x, y in zip(et[1:6], at[1:6], strict=True)) or et[6:] != at[6:]:
            problems.append(f"track {et[0]} differs")
    for ev, av in zip(e.vias, a.vias, strict=True):
        if not all(_near(x, y) for x, y in zip(ev[1:5], av[1:5], strict=True)) or ev[5:] != av[5:]:
            problems.append(f"via {ev[0]} differs")
    (eb, eclosed), (ab, aclosed) = e.outline, a.outline
    if (eb is None) != (ab is None) or (
        eb is not None and ab is not None and not all(_near(x, y) for x, y in zip(eb, ab, strict=True))
    ):
        problems.append("board outline differs")
    if eclosed != aclosed:
        problems.append("board outline closure differs")
    if e.edges is not None and a.edges is not None:
        problems += _shape_differences("outline drawings", e.edges, a.edges)
    problems += _shape_differences("drawings", e.drawings, a.drawings)
    problems += _shape_differences("texts", e.texts, a.texts)
    problems += _shape_differences("zones", e.zones, a.zones)
    if e.layers != a.layers:
        problems.append("layer table differs")
    if e.stackup != a.stackup:
        problems.append("stackup differs")
    return problems


def _files(data: bytes, filename: str | None) -> ProjectFiles:
    return read_project(data) if is_project_archive(filename, data[:8]) else ProjectFiles("", data)


def _packed(data: bytes, files: ProjectFiles, board: bytes) -> bytes:
    return replace_board_member(data, files.board_name, board) if files.board_name else board


def _fill_needed(design: PCBDesign, changes: list[Change], rules: str) -> str:
    left = poured(design, changes)
    if not left:
        return "no"
    if any(ch.kind == ChangeKind.FILL_ZONES for ch in changes):
        return "yes"
    was_filled = any(z.filled for z in design.zones if z.id in left)
    drawn = any(ch.target.id in left and ch.after.keys() - KEEPS_FILL for ch in changes)
    if not (was_filled or drawn) or not moves_copper(design, changes):
        return "no"
    return "ask" if rules == "defaults" else "yes"


def export_changes(data: bytes, filename: str | None, changes: list[Change]) -> ExportResult:
    """Patch ``data`` (a board or project archive) with ``changes`` and verify the result."""
    files = _files(data, filename)
    board = files.board
    # Large boards: parse once (one tree shared by the patcher and the adapter), then keep only a
    # compact digest of the expected result before re-parsing the patched file, so a single full
    # board is in memory at any time.
    parsed = parse_with_spans(board)
    patched = patch_board(board, [c.model_dump(mode="json") for c in changes], parsed)
    original = parsed.design
    del parsed
    before = {la.name for la in original.layers}
    applied = [changes[i] for i in patched.applied]
    rules = "project" if files.project is not None else "board" if has_pen(original) else "defaults"
    fill = _fill_needed(original, applied, rules)
    after = apply(original, applied, copy=False)
    now = {la.name for la in after.layers}
    zones = [z.id or "" for z in after.zones]
    expected = digest(after, frozenset(now - before))
    del original, after
    gc.collect()
    if before - now and (left := still_named(patched.data.decode("utf-8"), before - now)):
        raise ExportVerificationError([f"something VIA doesn't show is still on {' and '.join(left)}"])
    actual = digest(KiCadAdapter().parse(patched.data, filename="board.kicad_pcb"), frozenset(now - before))
    problems = compare(expected, actual)
    if problems:
        raise ExportVerificationError(problems)
    return ExportResult(
        data=_packed(data, files, patched.data), board=patched.data, applied=patched.applied,
        refused=patched.refused, board_member=files.board_name or None, fill=fill, rules=rules, zones=zones,
    )  # fmt: skip


@dataclass
class ConversionResult:
    data: bytes
    filename: str
    #: What is different from the original, or missing.
    notes: list[ParseWarning]
    #: As in ``ExportResult``.
    fill: str
    rules: str


def convert_board(data: bytes, filename: str | None) -> ConversionResult:
    """A board from another tool as a new KiCad board. The file is read again and has to be what was meant."""
    done = to_kicad(parse_pcb(data, filename=filename))
    made, name = kicad_files(done, Path(filename or "board").stem)
    expected = digest(done.design)
    rules = "project" if done.design.constraints.rules_source == "project_file" else "defaults"
    empty = any(not z.keepout and not z.fills for z in done.design.zones)
    notes = done.notes
    del done
    gc.collect()
    problems = compare(expected, digest(KiCadAdapter().parse(_files(made, name).board, filename="board.kicad_pcb")))
    if problems:
        raise ExportVerificationError(problems)
    return ConversionResult(made, name, notes, fill="yes" if empty and rules == "project" else "no", rules=rules)


def fill_board(data: bytes, filename: str | None, copper: Any) -> bytes:
    """``data`` with the copper KiCad computed for its zones (see ``via_pcb.zone_fill``), and nothing else changed."""
    files = _files(data, filename)
    parsed = parse_with_spans(files.board)
    pieces = read_copper(parsed.design, copper)
    filled = fill_file(parsed, pieces)
    set_copper(parsed.design, pieces)
    expected = digest(parsed.design)
    del parsed, pieces
    gc.collect()
    problems = compare(expected, digest(KiCadAdapter().parse(filled, filename="board.kicad_pcb")))
    if problems:
        raise ExportVerificationError(problems)
    return _packed(data, files, filled)


def zone_copper(data: bytes, filename: str | None, copper: Any) -> list[list[dict[str, Any]]]:
    """The same copper as ``PCBDesign`` holds it, per zone: for showing it on a board that isn't saved."""
    design = KiCadAdapter().parse(_files(data, filename).board, filename="board.kicad_pcb")
    set_copper(design, read_copper(design, copper))
    return [[f.model_dump() for f in z.fills or []] for z in design.zones]
