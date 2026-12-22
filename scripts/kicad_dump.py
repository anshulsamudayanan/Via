"""Runs inside KiCad's own Python (see ``kicad_compare.py``): edit the footprints of a board with
KiCad's own functions, and write down where KiCad says everything ends up. Numbers are coordinates or
angles and may differ by a rounding; everything that has to be exactly equal is written as text.

Usage: ``python3 kicad_dump.py job.json out.json``. The job is a list of ``{"board": path, "ops": [...]}``.
An operation names a footprint by index (``i``) and what to do with it; see ``apply``. With ``"brief"``
only the basics are written, using functions every KiCad since 5.1 has.
"""

import json
import sys

import pcbnew


def mm(v):
    return [v.x, v.y]


def polys(ps):
    outlines = [ps.Outline(i) for i in range(ps.OutlineCount())]
    return [[mm(o.CPoint(k)) for k in range(o.PointCount())] for o in outlines]


def zone_outline(z):
    """Corners and arcs. KiCad samples an arc again on every load, so its points aren't comparable."""
    chains = [z.Outline().Outline(i) for i in range(z.Outline().OutlineCount())]
    corners = [[mm(o.CPoint(k)) for k in range(o.PointCount()) if not o.IsArcSegment(k)] for o in chains]
    arcs = [o.Arc(k) for o in chains for k in range(o.ArcCount())]
    return {
        "outline": corners,
        "arcs": sorted([*sorted([mm(a.GetP0()), mm(a.GetP1())]), mm(a.GetArcMid()), [a.GetRadius(), 0]] for a in arcs),
    }


def pad_polygon(pad, layer):
    ps = pcbnew.SHAPE_POLY_SET()
    pad.TransformShapeToPolygon(ps, layer, 0, 2000, pcbnew.ERROR_INSIDE)
    return polys(ps)


def justify(t):
    return f"{t.GetHorizJustify()} {t.GetVertJustify()} {'mirrored' if t.IsMirrored() else ''}"


def drawn(t):
    """Where the letters of an outline font really are, which a stale glyph cache in the file would betray.
    KiCad's own font has no cache: its letters follow from the position, angle and justification."""
    if not t.GetFontName():
        return []
    ps = pcbnew.SHAPE_POLY_SET()
    t.TransformTextToPolySet(ps, 0, 2000, pcbnew.ERROR_INSIDE)
    box = ps.BBox()
    return [mm(box.GetOrigin()), mm(box.GetEnd())]


def text(b, t):
    return {
        "kind": "text", "text": t.GetText(), "layer": b.GetLayerName(t.GetLayer()), "at": mm(t.GetTextPos()),
        "angle": t.GetTextAngleDegrees(), "justify": justify(t), "visible": t.IsVisible(), "drawn": drawn(t),
    }  # fmt: skip


def shape(b, s):
    kind = s.GetShape()
    d = {"kind": "shape", "shape": str(kind), "layer": b.GetLayerName(s.GetLayer()), "width": s.GetWidth()}
    if kind == pcbnew.SHAPE_T_POLY:
        d["outline"] = polys(s.GetPolyShape())
    elif kind == pcbnew.SHAPE_T_BEZIER:
        d["points"] = [mm(s.GetStart()), mm(s.GetBezierC1()), mm(s.GetBezierC2()), mm(s.GetEnd())]
    elif kind == pcbnew.SHAPE_T_ARC:
        d["ends"], d["points"] = sorted([mm(s.GetStart()), mm(s.GetEnd())]), [mm(s.GetArcMid())]
    elif kind == pcbnew.SHAPE_T_CIRCLE:
        d["points"], d["radius"] = [mm(s.GetCenter())], s.GetRadius()
    elif kind == pcbnew.SHAPE_T_RECT:
        (ax, ay), (bx, by) = mm(s.GetStart()), mm(s.GetEnd())
        d["points"] = [[min(ax, bx), min(ay, by)], [max(ax, bx), max(ay, by)]]
    else:
        d["points"] = [mm(s.GetStart()), mm(s.GetEnd())]
    return d


def textbox(b, t):
    d = shape(b, t)
    corners = [mm(c) for c in t.GetCorners()]
    return {
        **d, "kind": "textbox", "text": t.GetText(), "angle": t.GetTextAngleDegrees(), "justify": justify(t),
        "corners": sorted(corners), "at": mm(t.GetDrawPos()), "drawn": drawn(t),
    }  # fmt: skip


def footprint(b, f):
    def layers(ls):
        return sorted(b.GetLayerName(layer) for layer in ls.Seq())

    pads = []
    for p in f.Pads():
        cu = list(p.GetLayerSet().CuStack()) or [p.GetLayer()]
        pads.append({
            "number": p.GetNumber(), "at": mm(p.GetPosition()), "angle": p.GetOrientationDegrees(),
            "layers": layers(p.GetLayerSet()), "net": p.GetNetname(), "copper_at": mm(p.ShapePos(cu[0])),
            "outline": pad_polygon(p, cu[0]), "drill": mm(p.GetDrillSize()),
        })  # fmt: skip
    items = []
    for g in f.GraphicalItems():
        make = {"PCB_TEXT": text, "PCB_TEXTBOX": textbox, "PCB_SHAPE": shape}.get(g.GetClass())
        items.append(make(b, g) if make else {"kind": g.GetClass()})
    fields = {x.GetName(): text(b, x) for x in f.GetFields()}
    return {
        "reference": f.GetReference(), "value": f.GetValue(), "id": f.m_Uuid.AsString(), "at": mm(f.GetPosition()),
        "angle": f.GetOrientationDegrees(), "layer": b.GetLayerName(f.GetLayer()), "locked": f.IsLocked(),
        "attributes": str(f.GetAttributes()), "footprint": f.GetFPIDAsString(), "path": f.GetPath().AsString(),
        "fields": fields, "pads": pads, "items": items,
        "zones": [{**zone_outline(z), "layers": layers(z.GetLayerSet())} for z in f.Zones()],
        "groups": [f"{len(list(g.GetItems()))} items" for g in f.Groups()],
        "ids": [x.m_Uuid.AsString() for x in [f, *f.Pads(), *f.GraphicalItems(), *f.Zones(), *f.Groups()]],
    }  # fmt: skip


def brief(b):
    fps = b.GetFootprints() if hasattr(b, "GetFootprints") else b.GetModules()
    return [
        {
            "reference": f.GetReference(), "value": f.GetValue(), "bottom": str(f.IsFlipped()),
            "locked": str(f.IsLocked()), "at": mm(f.GetPosition()), "angle": f.GetOrientationDegrees(),
            "pads": [
                {"at": mm(p.GetPosition()), "angle": p.GetOrientationDegrees(), "net": p.GetNetname()} for p in f.Pads()
            ],
        }
        for f in fps
    ]  # fmt: skip


def apply(b, fps, op):
    """What a person would do to one footprint in KiCad's editor."""
    f = fps[op["i"]]
    if op.get("remove"):
        b.Delete(f)  # Remove() breaks KiCad's Python bindings
        return
    if op.get("copy"):
        f = pcbnew.Cast_to_FOOTPRINT(f.Duplicate())
        f.SetPath(pcbnew.KIID_PATH())
        b.Add(f)
    if op.get("flip"):
        f.Flip(f.GetPosition(), pcbnew.FLIP_DIRECTION_LEFT_RIGHT)
    if "r" in op:
        turn = (op["r"] - f.GetOrientationDegrees()) % 360
        if min(turn, 360 - turn) > 1e-6:
            f.Rotate(f.GetPosition(), pcbnew.EDA_ANGLE(turn, pcbnew.DEGREES_T))
        f.Move(pcbnew.VECTOR2I(*op["p"]) - f.GetPosition())
    if "reference" in op:
        f.SetReference(op["reference"])
    if "value" in op:
        f.SetValue(op["value"])
    if "locked" in op:
        f.SetLocked(op["locked"])
    for flag, on in op.get("flags", {}).items():
        {"dnp": f.SetDNP, "exclude_from_bom": f.SetExcludedFromBOM}[flag](on)
    for name, text in op.get("properties", {}).items():
        f.SetField(name, text)
    for i, net in op.get("pad_nets", {}).items():
        list(f.Pads())[int(i)].SetNet(b.FindNet(net or 0))


def main():
    with open(sys.argv[1]) as fh:
        job = json.load(fh)
    out = []
    for step in job:
        b = pcbnew.LoadBoard(step["board"])
        if step.get("brief"):
            out.append(brief(b))
            continue
        fps = list(b.GetFootprints())
        for op in step.get("ops", []):
            apply(b, fps, op)
        tracks = [[mm(t.GetStart()), mm(t.GetEnd())] for t in b.GetTracks()]
        groups = [f"{len(list(g.GetItems()))} items" for g in b.Groups()]
        out.append({"footprints": [footprint(b, f) for f in b.GetFootprints()], "tracks": tracks, "groups": groups})
    with open(sys.argv[2], "w") as fh:
        json.dump(out, fh)


if __name__ == "__main__":
    main()
