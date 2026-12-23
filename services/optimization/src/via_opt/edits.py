"""The optimizer's changes as the edits Studio makes, so that taking a proposal is an edit like any other.

The optimizer says "this via gets larger" or "the outline becomes this rectangle"; Studio sets values of single
objects, which it can show, undo and merge. Both give the same board.
"""

from __future__ import annotations

import math

from via_opt.changes import STATE_KINDS, Change, ChangeKind, Target, own_edges, resolve
from via_pcb.models import Graphic, PCBDesign


def as_edits(design: PCBDesign, change: Change) -> list[Change]:
    """What Studio does to ``design`` for ``change``. Raises ``LookupError`` or ``ValueError`` when it can't."""
    if change.kind == ChangeKind.SET_OUTLINE_RECT:
        return resolve(design, _outline(design, change))
    return resolve(design, [change.model_copy(update={"kind": STATE_KINDS.get(change.kind, change.kind)})])


def _outline(design: PCBDesign, change: Change) -> list[Change]:
    """The pieces of the outline moved to the new rectangle: each line stays the side it is, the rest goes."""
    own = own_edges(design)
    if len(own) != len(design.outline.graphics):
        raise ValueError("part of the outline belongs to a footprint")
    x1, y1, x2, y2 = (float(change.after[k]) for k in ("min_x", "min_y", "max_x", "max_y"))
    corners = [(x1, y1), (x2, y1), (x2, y2), (x1, y2)]
    keep: dict[str, list[tuple[float, float]]] = {}
    rect = next((g for g in own if g.kind == "rect"), None)
    lines = [g for g in own if g.kind == "line"]
    if rect is not None:
        keep[rect.id or ""] = [corners[0], corners[2]]
    elif len(lines) >= 4:
        for i in range(4):
            side = (corners[i], corners[(i + 1) % 4])
            line = min((g for g in lines if g.id not in keep), key=lambda g: _apart(g, side))
            start = line.points[0]
            keep[line.id or ""] = sorted(side, key=lambda c: math.dist(c, (start.x, start.y)))
    else:
        raise ValueError("the outline isn't made of lines or a rectangle")

    def edit(g: Graphic) -> Change:
        points = keep.get(g.id or "")
        return Change(
            kind=ChangeKind.EDIT_GRAPHIC if points else ChangeKind.REMOVE_GRAPHIC,
            target=Target(kind="graphic", id=g.id or "", label="Board outline"),
            after={"points": [list(p) for p in points]} if points else {}, before={}, reason=change.reason,
        )  # fmt: skip

    return [edit(g) for g in own]


def _apart(line: Graphic, side: tuple[tuple[float, float], tuple[float, float]]) -> float:
    a, b = ((p.x, p.y) for p in line.points[:2])
    return min(math.dist(a, side[0]) + math.dist(b, side[1]), math.dist(a, side[1]) + math.dist(b, side[0]))
