"""Runs inside KiCad's own Python (see ``kicad_compare.py``): edit the footprints, tracks and vias of a board
with KiCad's own functions, and write down where KiCad says everything ends up, or what it reads in a file.
Numbers are coordinates or angles and may differ by a rounding; everything that has to be exactly equal is
written as text.

Usage: ``python3 kicad_dump.py job.json out.json``. The job is a list of ``{"board": path, "ops": [...]}``.
An operation names a footprint, track or via by index (``i``, ``track``, ``via``) and what to do with it; see
``apply`` and ``apply_copper``. With ``"brief"`` only the basics are written, using functions every KiCad since
5.1 has.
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


def as_saved(path):
    """The board as its file says. ``LoadBoard`` also gives tracks and vias the net of the pads they touch."""
    io = getattr(pcbnew, "PCB_IO_MGR", None) or pcbnew.IO_MGR
    plugin = io.PluginFind(io.KICAD_SEXP)
    return (getattr(plugin, "LoadBoard", None) or plugin.Load)(path, None)


def is_via(t):
    return t.GetClass() in {"VIA", "PCB_VIA"}


def copper(b, t):
    """A track or via as one line of text: its numbers have to be exactly the same."""
    ends = [*mm(t.GetStart()), *(mm(t.GetMid()) if t.GetClass() == "PCB_ARC" else []), *mm(t.GetEnd())]
    if is_via(t):
        width = t.GetWidth(pcbnew.F_Cu) if hasattr(t, "Padstack") else t.GetWidth()
        ends = [*mm(t.GetPosition()), t.GetDrillValue()]
        layers = [b.GetLayerName(t.TopLayer()), b.GetLayerName(t.BottomLayer())]
    else:
        width, layers = t.GetWidth(), [b.GetLayerName(t.GetLayer())]
    what = "via" if is_via(t) else "track"
    return " ".join(map(str, [what, *ends, width, *layers, repr(str(t.GetNetname())), bool(t.IsLocked())]))


def tracks_of(b):
    return sorted(copper(b, t) for t in b.GetTracks())


def call(o, *names):
    """The first of these functions that this version of KiCad has: names change, meanings don't."""
    return next(getattr(o, n) for n in names if hasattr(o, n))()


#: Layer number -> its name in the file. What functions such as ``GetLayerName`` say depends on the version.
LAYERS = {
    getattr(pcbnew, name.replace(".", "_")): name
    for name in [
        "F.Cu", *(f"In{n}.Cu" for n in range(1, 31)), "B.Cu", "F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "F.Paste",
        "B.Paste", "F.Adhes", "B.Adhes", "F.CrtYd", "B.CrtYd", "F.Fab", "B.Fab", "Dwgs.User", "Cmts.User",
        "Eco1.User", "Eco2.User", "Edge.Cuts", "Margin", *(f"User.{n}" for n in range(1, 10)),
    ]
    if hasattr(pcbnew, name.replace(".", "_"))
}  # fmt: skip


def layer_names(ls):
    return sorted(LAYERS[i] for i in ls.Seq())


def rings(ps):
    """The corners of an outline and its cut-outs. KiCad samples rounded edges in its own way."""
    chains = [ps.Outline(0), *(ps.Hole(0, h) for h in range(ps.HoleCount(0)))]
    if any(c.ArcCount() for c in chains if hasattr(c, "ArcCount")):
        return "rounded"
    return [[mm(c.CPoint(k)) for k in range(c.PointCount())] for c in chains]


def zone(z):
    d = {
        "net": z.GetNetname(), "name": z.GetZoneName() if hasattr(z, "GetZoneName") else "",
        "layers": layer_names(z.GetLayerSet()), "locked": str(z.IsLocked()),
        "rings": rings(z.Outline()),
    }  # fmt: skip
    if call(z, "GetIsRuleArea", "GetIsKeepout"):
        no = [z.GetDoNotAllowTracks(), z.GetDoNotAllowVias(), z.GetDoNotAllowCopperPour()]
        if hasattr(z, "GetDoNotAllowPads"):
            no += [z.GetDoNotAllowPads(), z.GetDoNotAllowFootprints()]
        return {**d, "forbids": str([bool(x) for x in no])}
    d["filled"] = {
        LAYERS[i]: z.GetFilledPolysList(i).OutlineCount() for i in z.GetLayerSet().Seq()
    } if hasattr(z, "GetIsRuleArea") else {"": z.GetFilledPolysList().OutlineCount()}  # fmt: skip
    smooth, islands = z.GetCornerSmoothingType(), z.GetIslandRemovalMode() if hasattr(z, "GetIslandRemovalMode") else 0
    d["settings"] = str([call(z, "GetAssignedPriority", "GetPriority"), int(z.GetPadConnection()), smooth, islands])
    d["sizes"] = [
        call(z, "GetLocalClearance", "GetZoneClearance"), z.GetMinThickness(), z.GetThermalReliefGap(),
        call(z, "GetThermalReliefSpokeWidth", "GetThermalReliefCopperBridge"),
        z.GetCornerRadius() if smooth else 0, z.GetMinIslandArea() / 1e6 if islands == 2 else 0,
    ]  # fmt: skip
    return d


def drawing(s):
    """Lines and rectangles by their ends, circles by centre and radius, arcs by three points (KiCad 5: centre,
    start and angle), polygons by their corners."""
    kind = ["line", "rect", "arc", "circle", "polygon", "curve"][int(s.GetShape())]
    d = {
        "kind": kind, "layer": LAYERS[s.GetLayer()], "locked": str(s.IsLocked()), "width": s.GetWidth(),
        "net": s.GetNetname() if hasattr(s, "GetNetname") else "",
    }  # fmt: skip
    if hasattr(s, "IsFilled"):
        d["filled"] = str(s.IsFilled())
    if kind == "polygon":
        d["rings"] = rings(s.GetPolyShape())
    elif kind == "arc" and not hasattr(s, "GetArcMid"):
        d["arc5"] = [*mm(s.GetCenter()), *mm(s.GetArcStart()), s.GetAngle() / 10]
    elif kind == "arc":
        d["arc"] = [mm(s.GetStart()), mm(s.GetArcMid()), mm(s.GetEnd())]
    elif kind == "circle":
        d["points"], d["radius"] = [mm(s.GetCenter())], s.GetRadius()
    else:
        d["points"] = sorted([mm(s.GetStart()), mm(s.GetEnd())])
    return d


def board_text(t):
    return {
        "text": t.GetText(), "layer": LAYERS[t.GetLayer()], "locked": str(t.IsLocked()),
        "at": mm(t.GetTextPos()), "angle": t.GetTextAngleDegrees(),
        "size": [t.GetTextWidth(), t.GetTextHeight(), call(t, "GetTextThickness", "GetThickness")],
        "style": str([bool(t.IsBold()), bool(t.IsItalic()), bool(t.IsMirrored()), int(t.GetHorizJustify()),
                      int(t.GetVertJustify())]),
    }  # fmt: skip


def board_objects(b):
    zones = b.Zones() if hasattr(b, "Zones") else [b.GetArea(i) for i in range(b.GetAreaCount())]
    drawings = list(b.GetDrawings())
    copper = [i for i in b.GetEnabledLayers().Seq() if pcbnew.IsCopperLayer(i)]
    return {
        "zones": [zone(z) for z in zones],
        "drawings": [drawing(d) for d in drawings if d.GetClass() in {"PCB_SHAPE", "DRAWSEGMENT"}],
        "texts": [board_text(t) for t in drawings if t.GetClass() in {"PCB_TEXT", "PTEXT"}],
        "layers": {LAYERS[i]: [str(b.GetLayerName(i)), str(int(b.GetLayerType(i)))] for i in copper},
    }  # fmt: skip


def brief_footprints(b):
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


def apply_copper(b, tracks, vias, op):
    """The same for one track or via; ``new`` makes one."""
    if op.get("new"):
        t = pcbnew.PCB_TRACK(b) if "start" in op else pcbnew.PCB_VIA(b)
        if is_via(t):
            t.SetViaType(pcbnew.VIATYPE_THROUGH)
            t.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
        b.Add(t)
    else:
        t = tracks[op["track"]] if "track" in op else vias[op["via"]]
    if op.get("remove"):
        b.Delete(t)
        return
    for name, set_to in (("start", t.SetStart), ("end", t.SetEnd), ("at", t.SetPosition)):
        if name in op:
            set_to(pcbnew.VECTOR2I(*op[name]))
    for name, set_to in (("width", t.SetWidth), ("drill", getattr(t, "SetDrill", None)), ("locked", t.SetLocked)):
        if name in op:
            set_to(op[name])
    if "layer" in op:
        t.SetLayer(b.GetLayerID(op["layer"]))
    if "net" in op:
        t.SetNet(b.FindNet(op["net"] or 0))


def main():
    with open(sys.argv[1]) as fh:
        job = json.load(fh)
    out = []
    for step in job:
        b = as_saved(step["board"])
        if step.get("brief"):
            footprints = brief_footprints(pcbnew.LoadBoard(step["board"]))
            out.append({"footprints": footprints, "tracks": tracks_of(b), **board_objects(b)})
            continue
        fps = list(b.GetFootprints())
        both = list(b.GetTracks())
        tracks, vias = [t for t in both if not is_via(t)], [t for t in both if is_via(t)]
        for op in step.get("ops", []):
            if "i" in op:
                apply(b, fps, op)
            else:
                apply_copper(b, tracks, vias, op)
        groups = [f"{len(list(g.GetItems()))} items" for g in b.Groups()]
        footprints = [footprint(b, f) for f in b.GetFootprints()]
        out.append({"footprints": footprints, "tracks": tracks_of(b), "groups": groups})
    with open(sys.argv[2], "w") as fh:
        json.dump([hasattr(pcbnew, "MODULE"), out], fh)


if __name__ == "__main__":
    main()
