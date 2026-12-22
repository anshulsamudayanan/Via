"""Export accepted changes by patching the original KiCad file, then prove the patch is right.

``via_pcb.patch`` edits only the target nodes' text. Here the patched board is parsed again and
compared with ``apply(original, changes)``: every changed object must match what the change says,
and every other object must be exactly as it was. Any mismatch fails the export; VIA never hands
out a file it hasn't verified.
"""

from __future__ import annotations

import gc
import math
from array import array
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import NamedTuple

from via_opt.changes import Change, apply
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import Component, PCBDesign, Point
from via_pcb.patch import board_of, parse_with_spans, patch_board, replace_board_member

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


class PartDigest(NamedTuple):
    """One component. ``facts`` has to be equal; the numbers may differ by a rounding."""

    facts: dict[str, object]
    x: float
    y: float
    rotation: float
    pads: tuple[PadDigest, ...]
    #: Every drawing's points, one after the other (a rectangle as its four corners).
    drawing: array[float]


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
        PadDigest(p.number, p.position.x, p.position.y, p.rotation, p.net, shared(p.layers))
        for p in c.pads
    )  # fmt: skip
    return PartDigest(facts, c.position.x, c.position.y, c.rotation, pads, drawing)


@dataclass
class Digest:
    """What verification compares: far smaller than the design on large boards."""

    counts: tuple[int, ...]
    components: list[PartDigest]
    tracks: list[tuple[str, float, float, float, float, float, str, str | None, bool]]
    vias: list[tuple[str, float, float, float, float, str | None, frozenset[str], bool]]
    outline: tuple[tuple[float, float, float, float] | None, bool]


def digest(d: PCBDesign) -> Digest:
    bb = d.outline.bbox
    layer_sets: dict[tuple[str, ...], frozenset[str]] = {}

    def shared(names: list[str]) -> frozenset[str]:  # boards have few distinct ones
        return layer_sets.setdefault(tuple(names), frozenset(names))

    return Digest(
        counts=(len(d.components), len(d.tracks), len(d.vias), len(d.zones), len(d.nets)),
        components=[_part(c, shared) for c in d.components],
        tracks=[
            (t.id or "", t.width, t.start.x, t.start.y, t.end.x, t.end.y, t.layer, t.net, t.locked) for t in d.tracks
        ],
        vias=[
            (v.id or "", v.position.x, v.position.y, v.diameter, v.drill, v.net, shared(v.layers), v.locked)
            for v in d.vias
        ],
        outline=((bb.min_x, bb.min_y, bb.max_x, bb.max_y) if bb else None, d.outline.closed),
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
        if not same_place or (ep.number, ep.net, ep.layers) != (ap.number, ap.net, ap.layers):
            out.append(f"{name} pad {ep.number} {ap} != {ep}")
    if len(e.drawing) != len(a.drawing) or not all(map(_near, e.drawing, a.drawing)):
        out.append(f"{name} drawing differs")
    return out


def compare(expected: PCBDesign | Digest, actual: PCBDesign | Digest) -> list[str]:
    """Differences between the design a change set should produce and the one the patch produced."""
    e = expected if isinstance(expected, Digest) else digest(expected)
    a = actual if isinstance(actual, Digest) else digest(actual)
    names = ("components", "tracks", "vias", "zones", "nets")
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
    return problems


def export_changes(data: bytes, filename: str | None, changes: list[Change]) -> ExportResult:
    """Patch ``data`` (a board or project archive) with ``changes`` and verify the result."""
    board, member = board_of(data, filename)
    # Large boards: parse once (one tree shared by the patcher and the adapter), then keep only a
    # compact digest of the expected result before re-parsing the patched file, so a single full
    # board is in memory at any time.
    text, root, original = parse_with_spans(board)
    patched = patch_board(board, [c.model_dump(mode="json") for c in changes], design=original, parsed=(text, root))
    del text, root
    expected = digest(apply(original, [changes[i] for i in patched.applied], copy=False))
    del original
    gc.collect()
    actual = digest(KiCadAdapter().parse(patched.data, filename="board.kicad_pcb"))
    problems = compare(expected, actual)
    if problems:
        raise ExportVerificationError(problems)
    out = replace_board_member(data, member, patched.data) if member else patched.data
    return ExportResult(
        data=out, board=patched.data, applied=patched.applied, refused=patched.refused, board_member=member
    )
