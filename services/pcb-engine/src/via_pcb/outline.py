"""The board outline assembled from its Edge.Cuts drawings, for the parser and for edits that move some."""

from __future__ import annotations

from via_pcb import geometry as geo
from via_pcb.models import BoardOutline, BoundingBox, Graphic


def board_outline(graphics: list[Graphic]) -> tuple[BoardOutline, int]:
    """The outline, and how many of its chains don't close (then it has no area)."""
    if not graphics:
        return BoardOutline(), 0
    edges: list[geo.OutlineEdge] = []
    bbox = geo.BBox()
    for g in graphics:
        p = [(pt.x, pt.y) for pt in g.points]
        if g.kind == "line":
            edges.append(geo.OutlineEdge(p))
        elif g.kind == "arc":
            edges.append(geo.OutlineEdge(geo.sample_arc(p[0], p[1], p[2])))
        elif g.kind == "circle":
            edges.append(geo.OutlineEdge(geo.sample_circle(p[0], geo.distance(p[0], p[1])), closed=True))
        elif g.kind == "rect":
            (x1, y1), (x2, y2) = p
            edges.append(geo.OutlineEdge([(x1, y1), (x2, y1), (x2, y2), (x1, y2)], closed=True))
        elif g.kind == "polygon":
            edges.append(geo.OutlineEdge(p, closed=True))
    for e in edges:
        bbox.extend(e.points)
    result = geo.assemble_outline(edges)
    area = round(result.area, 6) if result.closed and result.area is not None else None
    return BoardOutline(graphics=graphics, closed=result.closed, bbox=bounding_box(bbox), area=area), result.open_chains


def bounding_box(b: geo.BBox) -> BoundingBox | None:
    if b.empty:
        return None
    return BoundingBox(
        min_x=round(b.min_x, 6), min_y=round(b.min_y, 6), max_x=round(b.max_x, 6), max_y=round(b.max_y, 6)
    )
