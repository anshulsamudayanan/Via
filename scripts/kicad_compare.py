"""Check VIA's edits of footprints, tracks and vias against KiCad itself.

For every board, VIA patches the original file (three passes of turns, flips and moves, one of property
changes, copies and removals, a different operation per footprint, and one that changes or removes every
track and via and adds as many), and KiCad performs the same operations on the original with its own code.
KiCad then opens VIA's file, and both results must agree: footprint, pads and their copper shape, texts with
their justification, drawings, keep-out zones, layers and nets, to within 3 nanometres; tracks and vias exactly.

Needs Docker and a KiCad 9 image::

    .venv/bin/python scripts/kicad_compare.py [--image kicad/kicad:9.0.6] [board.kicad_pcb ...]

Without boards it uses the committed fixture and the real boards, when those have been fetched.

Two more passes add zones, keep-out areas, drawings and texts of every kind and then change all there are,
together with the board's copper layers. Here KiCad says what it reads in VIA's files, and that must be what
VIA reads in them, which ``export_changes`` has compared with what was asked for.

``--open`` does that for all passes, and works with any KiCad since 5.1. Use the version that wrote the board,
or a newer one.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
import uuid
from concurrent.futures import ProcessPoolExecutor
from itertools import repeat
from pathlib import Path
from typing import Any

from via_opt.changes import Change, resolve, takes_net
from via_opt.export import export_changes

from via_pcb import geometry as geo
from via_pcb.drawing_edit import V7_TEXT_LOCK, V8_NETS
from via_pcb.footprint_edit import V6, V8_DNP, V8_FIELDS
from via_pcb.models import Component, Graphic, LayerKind, PCBDesign, Point, Side, Zone
from via_pcb.patch import parse_with_spans, patch_board

ROOT = Path(__file__).resolve().parent.parent
TOL_NM = 3
#: One operation per footprint, in turn: degrees to turn to, whether to flip, and how far to move (mm).
OPS: list[tuple[float | None, bool, tuple[float, float]]] = [
    (90, False, (0, 0)), (None, True, (0, 0)), (180, False, (1.27, -2.54)), (None, False, (3.3, 4.1)),
    (270, True, (0, 0)), (37.5, False, (0, 0)), (45, True, (-5, 0.635)), (0, False, (0, 0)), (181, True, (0.1, 0.1)),
]  # fmt: skip


def plan(c: Component, op: tuple[float | None, bool, tuple[float, float]]) -> dict[str, Any]:
    """The state VIA is asked for. Like KiCad's Flip, a flip alone turns the part to 180° minus its angle."""
    turn, flip, (dx, dy) = op
    rotation = turn if turn is not None else (180 - c.rotation) % 360 if flip else c.rotation
    side = c.side if not flip else Side.BOTTOM if c.side == Side.TOP else Side.TOP
    x, y = round(c.position.x + dx, 6), round(c.position.y + dy, 6)
    return {"x": x, "y": y, "rotation": rotation, "side": str(side)}


def differences(a: Any, b: Any, path: str = "") -> list[str]:
    key = path.rsplit(".", 1)[-1]
    if key.startswith("angle"):
        d = (a - b) % 360
        return [] if min(d, 360 - d) < 1e-4 else [f"{path}: {a} != {b}"]
    if key.startswith("outline"):
        return [] if same_outline(a, b) else [f"{path}: outline differs"]
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys():
            return [f"{path}: {sorted(a)} != {sorted(b)}"]
        return [p for k in a for p in differences(a[k], b[k], f"{path}.{k}")]
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return [f"{path}: {len(a)} != {len(b)} entries"]
        return [p for i, (x, y) in enumerate(zip(a, b, strict=True)) for p in differences(x, y, f"{path}[{i}]")]
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
        return [] if abs(a - b) <= TOL_NM else [f"{path}: {a} != {b}"]
    return [] if a == b else [f"{path}: {a!r} != {b!r}"]


def same_outline(a: list[Any], b: list[Any]) -> bool:
    """The same corners in the same cyclic order; where a polygon starts and its direction don't matter."""
    if len(a) != len(b):
        return False
    return all(same_ring(x, y) for x, y in zip(a, b, strict=True))


def same_ring(a: list[Any], b: list[Any]) -> bool:
    if len(a) != len(b):
        return False
    if not a:
        return True
    start = min(range(len(b)), key=lambda i: math.dist(a[0], b[i]))
    turns = (b[start:] + b[:start], b[start::-1] + b[:start:-1])
    return any(all(math.dist(p, q) <= TOL_NM for p, q in zip(a, t, strict=True)) for t in turns)


def property_pass(design: PCBDesign, version: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """(VIA's changes, KiCad's operations): what the inspector and the footprint tools can do."""
    changes, ops = [], []
    nets = [n.name for n in design.nets if n.name]
    copper = {la.name for la in design.layers if la.kind == LayerKind.COPPER}
    for i, c in enumerate(design.components):
        after: dict[str, Any] = [
            {"reference": f"NEW{i}"}, {"value": f'{i} "k" \\'}, {"locked": not c.locked},
            {"locked": False, "value": ""},
            {"flags": {"exclude_from_bom": True} | ({"dnp": True} if version >= V8_DNP else {})},
            {"properties": {"MPN": f"part {i}"}}, {"pad_nets": {"0": nets[i % len(nets)]}}, {"pad_nets": {"0": None}},
            plan(c, (90, True, (10, 5))), {},
        ][i % 10]  # fmt: skip
        old_format = version < V6 and ("flags" in after or "properties" in after)
        if old_format or ("pad_nets" in after and not (c.pads and takes_net(c.pads[0], copper))):
            after = {"value": "x"}  # not something this board's format, or this part, can have
        kind, target = "edit_component", {"id": c.id, "label": c.reference}
        op = {"i": i, **after}
        if "side" in after:
            kind, target = "add_component", {"id": str(uuid.uuid5(uuid.NAMESPACE_OID, c.id or "")), "label": "copy"}
            after |= {"copy_of": c.id, "reference": f"COPY{i}", "locked": False}
            at = [round(after["x"] * 1e6), round(after["y"] * 1e6)]
            op = {"i": i, "copy": True, "flip": True, "r": after["rotation"], "p": at, "reference": after["reference"],
                  "locked": False}  # fmt: skip
        elif not after:
            kind, op = "remove_component", {"i": i, "remove": True}
        changes.append({"kind": kind, "target": target, "after": after})
        ops.append(op)
    return changes, ops


def geometry_pass(design: PCBDesign, shift: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    changes, ops = [], []
    for i, c in enumerate(design.components):
        op = OPS[(i + shift * 4) % len(OPS)]
        want = plan(c, op)
        changes.append({"kind": "edit_component", "target": {"id": c.id, "label": c.reference}, "after": want})
        at = [round(want["x"] * 1e6), round(want["y"] * 1e6)]
        ops.append({"i": i, "flip": op[1], "r": want["rotation"], "p": at})
    return changes, ops


def nm(p: Point) -> list[int]:
    return [round(p.x * 1e6), round(p.y * 1e6)]


def track_pass(design: PCBDesign) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Every track and via is changed or removed, and a new one is made for each."""
    changes, ops = [], []
    nets = [n.name for n in design.nets if n.name]
    copper = [la.name for la in design.layers if la.kind == LayerKind.COPPER]

    def do(kind: str, tid: str | None, after: dict[str, Any], op: dict[str, Any]) -> None:
        changes.append({"kind": kind, "target": {"id": tid}, "after": after})
        sizes = {"diameter": "width"}
        for k, v in after.items():
            if k in {"start", "end"}:
                op[k] = nm(Point(**v))
            elif k in {"width", "diameter", "drill"}:
                op[sizes.get(k, k)] = round(v * 1e6)
            elif k not in {"x", "y"}:
                op[k] = v
        if "x" in after:
            op["at"] = nm(Point(x=after["x"], y=after["y"]))
        ops.append(op)

    def new(i: int, what: str) -> str:
        return str(uuid.uuid5(uuid.NAMESPACE_OID, f"{what} {i}"))

    for i, t in enumerate(design.tracks):
        x, y = round(t.end.x + 0.113, 6), round(t.end.y - 1.13, 6)
        after: dict[str, Any] = [
            {"end": {"x": x, "y": y}}, {"width": 0.333}, {"layer": copper[i % len(copper)]},
            {"net": nets[i % len(nets)]}, {"net": ""}, {"locked": not t.locked}, {},
        ][i % 7]  # fmt: skip
        if t.kind == "arc" and "end" in after:
            after = {"width": 0.2}
        do("edit_track" if after else "remove_track", t.id, after, {"track": i, "remove": not after})
        x, y = i % 400, -50 - i // 400 * 0.5
        start, end = {"x": x, "y": y}, {"x": x + 0.623456, "y": y + 0.125}
        after = {"start": start, "end": end, "width": 0.15, "layer": copper[-1], "net": nets[i % len(nets)]}
        do("add_track", new(i, "track"), after | ({"locked": True} if i % 3 == 0 else {}), {"new": True})
    for i, v in enumerate(design.vias):
        after = [
            {"x": v.position.x + 0.5, "y": v.position.y}, {"diameter": 1.1, "drill": 0.55},
            {"net": nets[i % len(nets)]}, {"locked": not v.locked}, {},
        ][i % 5]  # fmt: skip
        do("edit_via" if after else "remove_via", v.id, after, {"via": i, "remove": not after})
        x, y = i % 400, -20 - i // 400
        after = {"x": x, "y": y + 0.125, "diameter": 0.61, "drill": 0.305, "net": nets[i % len(nets)]}
        do("add_via", new(i, "via"), after | ({"locked": True} if i % 3 == 0 else {}), {"new": True})
    return changes, ops


# --------------------------------------------------------- zones, drawings, texts, layers


def new_objects(design: PCBDesign, version: int) -> list[dict[str, Any]]:
    """Zones, keep-out areas, drawings and texts of every kind, in every setting this KiCad version has."""
    out: list[dict[str, Any]] = []
    nets = [n.name for n in design.nets if n.name]
    copper = [la.name for la in design.layers if la.kind == LayerKind.COPPER]
    v6, later = version >= V6, version >= V8_NETS

    def add(noun: str, state: dict[str, Any]) -> None:
        ident = str(uuid.uuid5(uuid.NAMESPACE_OID, f"{noun} {len(out)}"))
        out.append({"kind": f"add_{noun}", "target": {"kind": noun, "id": ident}, "after": state})

    def box(i: int, size: float = 6.0) -> list[list[float]]:
        x, y = 10.0 * (i % 20) - 0.123456, -80.0 - 10.0 * (i // 20)
        return [[x, y], [x + size, y], [x + size, y + size - 1], [x + size / 2, y + size], [x, y + size - 1]]

    settings: list[dict[str, Any]] = [
        {}, {"clearance": 0.2, "min_thickness": 0.3}, {"pad_connection": "solid"}, {"pad_connection": "none"},
        {"pad_connection": "thru_hole_only", "thermal_gap": 0.45, "thermal_bridge": 0.61},
        {"smoothing": "chamfer", "smoothing_radius": 0.4}, {"smoothing": "fillet", "smoothing_radius": 0.7},
        {"priority": 7}, {"net": ""},
        {"holes": [[[x + dx, y + dy] for dx, dy in ((1, 1), (3, 1), (3, 2.5))] for x, y in [box(9)[0]]]},
    ]  # fmt: skip
    if v6:
        settings += [{"islands": "never"}, {"islands": "below_area", "island_area": 12.5}, {"locked": True},
                     {"name": 'Pour "1"', "layers": copper}]  # fmt: skip
    for i, s in enumerate(settings):
        net = {"net": nets[i % len(nets)]}
        add("zone", {"outline": box(i), "layers": [copper[i % len(copper)]], "min_thickness": 0.25, **net, **s})
    rules = ("tracks", "vias", "copper_pour", *(("pads", "footprints") if v6 else ()))
    for i, no in enumerate(rules):
        allowed = {k: k != no for k in ("tracks", "vias", "pads", "copper_pour", "footprints")}
        add("zone", {"outline": box(20 + i), "layers": [copper[-1]] if i % 2 else copper, "keepout": allowed})
    shapes: list[dict[str, Any]] = [
        {"shape": "line", "points": [[0, -60], [5, -57.5]]}, {"shape": "circle", "points": [[12, -60], [12, -58.75]]},
        {"shape": "arc", "points": [[20, -60], [21, -61], [22, -60]]},
        {"shape": "arc", "points": [[30, -60], [31.9, -59.1], [30.5, -58.2]]},
        {"shape": "polygon", "points": box(3, 4.0), "filled": True},
        *([{"shape": "rect", "points": [[40, -60], [45, -56]]}, {"shape": "polygon", "points": box(4, 4.0)},
           {"shape": "rect", "points": [[50, -60], [55, -56]], "filled": True, "width": 0.0},
           {"shape": "circle", "points": [[60, -60], [61, -60]], "filled": True, "locked": True}] if v6 else []),
    ]  # fmt: skip
    there = [la.name for la in design.layers]
    for i, s in enumerate(shapes):
        for layer in (n for n in ("F.SilkS", "Dwgs.User", copper[0], "Edge.Cuts") if n in there):
            net = {"net": nets[i % len(nets)]} if layer == copper[0] and later else {}
            state = {"width": 0.15, "layer": layer, **s, **net}
            if layer == "Edge.Cuts" and not v6:
                state.pop("filled", None)  # KiCad 5 doesn't fill the outline
            add("graphic", state)
    silk = ("F.SilkS", "B.SilkS", copper[0]) if "B.SilkS" in there else (copper[0],) * 3
    for i in range(9):
        align, valign = ("left", "center", "right")[i % 3], ("top", "center", "bottom")[i // 3]
        add("text", {"text": f"Text {i}\nline 2" if i == 4 else f'Text "{i}"', "x": 10.0 * i, "y": -50.0,
                     "layer": silk[i % 3], "width": 1.2, "height": 1.5, "thickness": 0.18,
                     "align": align, "valign": valign, "mirrored": i % 3 == 1, "bold": i % 2 == 0, "italic": i > 5,
                     "rotation": 45.0 * i, "locked": version >= V7_TEXT_LOCK and i % 4 == 0})  # fmt: skip
    return out


def changed_objects(design: PCBDesign, version: int) -> list[dict[str, Any]]:
    """Every zone, drawing and text of the board gets one change, a different one each, or is removed."""
    out: list[dict[str, Any]] = []
    nets = [n.name for n in design.nets if n.name]
    copper = [la.name for la in design.layers if la.kind == LayerKind.COPPER]
    v6, v7, later = version >= V6, version >= V7_TEXT_LOCK, version >= V8_NETS
    there = [la.name for la in design.layers]
    silk, other = (n if n in there else copper[0] for n in ("B.SilkS", "Cmts.User"))

    def edit(noun: str, o: Any, choices: list[dict[str, Any] | None], i: int) -> None:
        after = next(c for c in choices[i % len(choices) :] + choices if c is not None)
        kind = "edit" if after else "remove"
        out.append({"kind": f"{kind}_{noun}", "target": {"kind": noun, "id": o.id}, "after": after})

    def moved(points: list[Point], dx: float, dy: float) -> list[list[float]]:
        return [[round(p.x + dx, 6), round(p.y + dy, 6)] for p in points]

    for i, z in enumerate(design.zones):
        shift = {"outline": moved(z.outline, 0.5, -0.25), "holes": [moved(h, 0.5, -0.25) for h in z.holes]}
        shape = shift if z.arcs else {"outline": [[1.5, -100.25], [9, -100], [5, -92.5]], "holes": []}
        if z.keepout:
            allowed = {k: k != "vias" for k in ("tracks", "vias", "pads", "copper_pour", "footprints")}
            edit("zone", z, [{"keepout": allowed}, shift, {"layers": [copper[0]]}, shape], i)
            continue
        spokes = {"pad_connection": "thermal", "thermal_gap": 0.4, "thermal_bridge": (z.min_thickness or 0) + 0.3}
        edit("zone", z, [
            shift, {"net": nets[(i * 7) % len(nets)]}, {"clearance": 0.35, "min_thickness": 0.111}, spokes,
            {"pad_connection": "solid"}, {"pad_connection": "none"}, {"smoothing": "fillet", "smoothing_radius": 0.33},
            {"smoothing": "none"}, {"priority": 3}, {"priority": 0}, {"islands": "never"} if v6 else None,
            {"islands": "below_area", "island_area": 7.5} if v6 else None, {"islands": "always"} if v6 else None,
            {"name": "New"} if v6 else None, {"name": ""} if v6 else None, {"locked": not z.locked} if v6 else None,
            {"layers": copper} if v6 else {"layers": [copper[-1]]}, shape, {},
        ], i * 5)  # fmt: skip
    own = [g for g in design.outline.graphics if g.id]
    for i, g in enumerate([*design.graphics, *own]):
        closed, on_copper = g.kind not in {"line", "arc"}, g.layer in copper
        edit("graphic", g, [
            {"points": moved(g.points, 0.5, -0.25)}, {"width": 0.222},
            {"layer": other, "net": ""} if v6 else None,
            {"filled": not g.filled, "width": 0.1} if closed and v6 else None,
            {"net": nets[i % len(nets)]} if on_copper and later else None, {"locked": not g.locked} if v6 else None,
            {"layer": "Edge.Cuts", "net": ""} if v6 else None, {},
        ], i)  # fmt: skip
    for i, t in enumerate(design.texts):
        edit("text", t, [
            {"text": 'New "text" \\ 1\nand 2'}, {"x": t.position.x + 1}, {"rotation": 33.0}, {"rotation": 0.0},
            {"layer": silk, "mirrored": True}, {"width": 2.0}, {"height": 0.8, "thickness": 0.1},
            {"bold": not t.bold}, {"italic": not t.italic}, {"align": "left", "valign": "top"},
            {"align": "center", "valign": "center", "mirrored": False}, {"locked": not t.locked} if v7 else None, {},
        ], i)  # fmt: skip
    count = {"count": len(copper) + 2}
    out.append({"kind": "set_copper_layer_count", "target": {"kind": "stackup", "id": "stackup"}, "after": count})
    for i, name in enumerate(copper):
        kind = {"type": ("power", "mixed", "jumper", "signal")[i % 4]}
        state = kind | ({"user_name": f"Layer {i}"} if v6 else {})
        out.append({"kind": "edit_layer", "target": {"kind": "layer", "id": name}, "after": state})
    return out


def object_passes(data: bytes, version: int) -> tuple[list[bytes], int, list[str]]:
    """(the files VIA wrote, how many changes, what it refused)."""
    files, done, refused = [], 0, []
    for make in (new_objects, changed_objects):
        base = files[-1] if files else data
        design = parse_with_spans(base).design
        plan = make(design, version)
        result = export_changes(base, None, resolve(design, [Change(**c, before={}, reason="test") for c in plan]))
        refused += [f"    refused {plan[i]['kind']} {plan[i]['after']}: {why}" for i, why in result.refused]
        files.append(result.data)
        done += len(plan)
    return files, done, refused


def compare_board(board: Path, image: str, only_open: bool) -> tuple[str, int, int]:
    """(report, edits compared, differences) for one board."""
    data = board.read_bytes()
    parsed = parse_with_spans(data)
    design = parsed.design
    version = int(design.source.format_version or 0)
    # Before KiCad 8, fields other than these have no place on the board; KiCad makes one up.
    placed = {"Reference", "Value"}
    if version >= V8_FIELDS:
        placed |= {k for c in design.components for k in c.properties} | {"Datasheet", "Description"}
    passes = [geometry_pass(design, shift) for shift in range(3)]
    passes += [property_pass(design, version), track_pass(design)]
    lines, job, expected, failures = [], [], [], 0
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        (work / "original.kicad_pcb").write_bytes(data)
        for n, (changes, ops) in enumerate(passes):
            result = patch_board(data, changes, parsed)
            failures += len(result.refused)
            lines += [f"    refused {changes[i]['kind']} {changes[i]['target']}: {why}" for i, why in result.refused]
            (work / f"{n}.kicad_pcb").write_bytes(result.data)
            if only_open:
                expected.append(result.data)
            else:
                job.append({"board": "/w/original.kicad_pcb", "ops": ops})
            job.append({"board": f"/w/{n}.kicad_pcb", "brief": only_open})
        files, done, refused = object_passes(data, version)
        failures += len(refused)
        lines += refused
        for n, file in enumerate(files):
            (work / f"objects{n}.kicad_pcb").write_bytes(file)
            job.append({"board": f"/w/objects{n}.kicad_pcb", "brief": True})
        kicad5, out = run_kicad(image, work, job)
    for n, (file, theirs) in enumerate(zip(files, out[-len(files) :], strict=True)):
        problems = differences(settled(theirs), as_via_reads_it(file, kicad5))
        failures += len(problems)
        seen = ", ".join(f"{len(theirs[k])} {k}" for k in ("zones", "drawings", "texts", "layers"))
        lines.append(f"{board.name} objects {n + 1} ({seen}): {len(problems)} differences")
        lines += [f"    {p}" for p in problems[:12]]
    out = out[: -len(files)]
    if only_open:
        expected, out = [as_via_reads_it(e, kicad5) for e in expected], [settled(o) for o in out]
    pairs = zip(expected, out, strict=True) if only_open else zip(out[::2], out[1::2], strict=True)
    for n, (theirs, ours) in enumerate(pairs):
        for f in () if only_open else (*theirs["footprints"], *ours["footprints"]):
            if f["reference"].startswith("COPY"):
                del f["id"]  # KiCad's own copy gets a random one
            texts = {k: v for k, v in f["fields"].items() if k in placed}
            f["fields"] = {k: v["text"] for k, v in f["fields"].items() if v["text"]} | {"placed": texts}
            del f["ids"]  # KiCad invents new ones on every load for objects a KiCad 5 file has none for
        if version < V6 and not kicad5:  # newer versions don't read where KiCad 5 keeps the lock of a track
            for lines_of in (theirs, ours):
                lines_of["tracks"] = sorted(t.rsplit(" ", 1)[0] for t in lines_of["tracks"])
        for board_parts in () if only_open else (theirs["footprints"], ours["footprints"]):
            board_parts.sort(key=lambda f: (f["reference"], f["at"]))  # KiCad puts a new part first, VIA last
        problems = differences(theirs, ours)
        failures += len(problems)
        lines.append(f"{board.name} pass {n + 1}: {len(problems)} differences")
        lines += [f"    {p}" for p in problems[:12]]
    return "\n".join(lines), done + sum(len(changes) for changes, _ in passes), failures


def settled(kicad: dict[str, Any]) -> dict[str, Any]:
    """Three points say which arc it is, but not where on it the second one lies, nor which end is the first.
    Curves are left out: VIA doesn't read them (and says so)."""
    kicad["drawings"] = [d for d in kicad["drawings"] if d["kind"] != "curve"]
    for d in kicad["drawings"]:
        if "arc5" in d:
            cx, cy, x, y, angle = d.pop("arc5")
            d["arc"] = [(x, y), *geo.arc_mid_from_center((x, y), (cx, cy), angle)]
        if "arc" in d:
            d["arc"] = an_arc(d["arc"])
    kicad["drawings"].sort(key=in_order)
    return kicad


def in_order(drawing: dict[str, Any]) -> str:
    """VIA keeps the outline apart from the other drawings."""
    where = drawing.get("points") or drawing.get("rings") or drawing["arc"][:2]
    return json.dumps([drawing["layer"], drawing["kind"], drawing["width"], where])


def an_arc(points: list[Any]) -> list[Any]:
    a, mid, b = geo.sample_arc(*(tuple(p) for p in points), 360)
    return [*sorted([list(a), list(b)]), list(mid)]


#: What KiCad's enumerations are called in VIA's model.
JOINED = ["none", "thermal", "solid", "thru_hole_only"]
SMOOTH = ["none", "chamfer", "fillet"]
ISLANDS = ["always", "never", "below_area"]
TYPES = ["signal", "power", "mixed", "jumper"]


def zone_as_read(z: Zone, named: dict[str, str], kicad5: bool) -> dict[str, Any]:
    layers = sorted(named.get(n, n) for n in z.layers)
    out: dict[str, Any] = {
        "net": z.net or "", "name": z.name or "", "layers": layers, "locked": str(z.locked),
        "rings": "rounded" if z.arcs else [[nm(p) for p in ring] for ring in (z.outline, *z.holes)],
    }  # fmt: skip
    if z.keepout and z.keepout_rules is not None:
        r = z.keepout_rules
        no = [r.tracks, r.vias, r.copper_pour, *([] if kicad5 else [r.pads, r.footprints])]
        return {**out, "forbids": str([x is False for x in no])}
    islands = [named.get(f.layer, f.layer) for f in z.fills or []]
    out["filled"] = {"": len(islands)} if kicad5 else {n: islands.count(n) for n in layers}
    smooth, mode = SMOOTH.index(z.smoothing or "none"), ISLANDS.index(z.islands or "always")
    out["settings"] = str([z.priority or 0, JOINED.index(z.pad_connection or "thermal"), smooth, mode])
    relief = [0.5 if v is None else v for v in (z.thermal_gap, z.thermal_bridge)]  # KiCad's, when the file is silent
    sizes = [z.clearance, z.min_thickness, *relief, z.smoothing_radius if smooth else 0]
    return out | {"sizes": [*(round((v or 0) * 1e6) for v in sizes), (z.island_area or 0) * 1e6 if mode == 2 else 0]}


def drawing_as_read(g: Graphic, named: dict[str, str], kicad5: bool) -> dict[str, Any]:
    out: dict[str, Any] = {
        "kind": g.kind, "layer": named.get(g.layer, g.layer), "locked": str(g.locked), "width": round(g.width * 1e6),
        "net": g.net or "",
    }  # fmt: skip
    if not kicad5:
        out["filled"] = str(g.filled)
    points = [nm(p) for p in g.points]
    if g.kind == "polygon":
        return out | {"rings": "rounded" if g.arcs else [points]}
    if g.kind == "arc":
        return out | {"arc": an_arc(points)}
    if g.kind == "circle":
        return out | {"points": points[:1], "radius": math.dist(*points)}
    return out | {"points": sorted(points)}


def as_via_reads_it(data: bytes, kicad5: bool) -> dict[str, Any]:
    """VIA's own parse of a file it wrote, in the form ``kicad_dump`` has for KiCad's."""
    d = parse_with_spans(data).design
    copper_layers = [la for la in d.layers if la.kind == LayerKind.COPPER]
    # A KiCad 5 board can call its copper layers anything; these are KiCad's own names for them.
    named = {
        la.name: la.name if la.name.endswith(".Cu") else {Side.TOP: "F.Cu", Side.BOTTOM: "B.Cu"}.get(la.side)
        or f"In{la.index}.Cu" for la in copper_layers
    }  # fmt: skip
    own = [g for g in d.outline.graphics if g.id]
    objects = {
        "zones": [zone_as_read(z, named, kicad5) for z in d.zones],
        "drawings": sorted((drawing_as_read(g, named, kicad5) for g in [*d.graphics, *own]), key=in_order),
        "texts": [
            {
                "text": t.text, "layer": named.get(t.layer, t.layer), "locked": str(t.locked), "at": nm(t.position),
                "angle": t.rotation, "size": [round((v or 0) * 1e6) for v in (t.width, t.height, t.thickness)],
                "style": str([t.bold, t.italic, t.mirrored, ("left", "center", "right").index(t.align) - 1,
                              ("top", "center", "bottom").index(t.valign) - 1]),
            }
            for t in d.texts
        ],
        "layers": {
            named[la.name]: [la.user_name or la.name, str(TYPES.index(la.source_type or "signal"))]
            for la in copper_layers
        },
    }  # fmt: skip
    shown = {la.name: la.user_name or la.name for la in d.layers}
    copper = [
        ["track", *nm(t.start), *(nm(t.mid) if t.mid else []), *nm(t.end), round(t.width * 1e6), shown[t.layer]]
        for t in d.tracks
    ] + [
        ["via", *nm(v.position), round(v.drill * 1e6), round(v.diameter * 1e6), *(shown[la] for la in v.layers)]
        for v in d.vias
    ]  # fmt: skip
    lines = sorted(
        " ".join(map(str, [*c, repr(o.net or ""), o.locked])) for c, o in zip(copper, [*d.tracks, *d.vias], strict=True)
    )
    footprints = [
        {
            "reference": c.reference, "value": c.value or "", "bottom": str(c.side == Side.BOTTOM),
            "locked": str(c.locked), "at": nm(c.position), "angle": c.rotation,
            "pads": [{"at": nm(p.position), "angle": p.rotation, "net": p.net or ""} for p in c.pads],
        }
        for c in d.components
    ]  # fmt: skip
    return {"footprints": footprints, "tracks": lines, **objects}


def run_kicad(image: str, work: Path, job: list[dict[str, Any]]) -> tuple[bool, list[Any]]:
    """(whether it is KiCad 5, what it found)."""
    (work / "job.json").write_text(json.dumps(job))
    (work / "kicad_dump.py").write_text((ROOT / "scripts/kicad_dump.py").read_text())
    cmd = ["docker", "run", "--rm", "--network", "none", "-v", f"{work}:/w", image, "python3", "/w/kicad_dump.py"]
    run = subprocess.run([*cmd, "/w/job.json", "/w/out.json"], capture_output=True, text=True)  # noqa: S603
    if run.returncode:
        raise SystemExit(f"KiCad failed:\n{run.stdout[-2000:]}\n{run.stderr[-2000:]}")
    return json.loads((work / "out.json").read_text())


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--image", default="kicad/kicad:9.0.6")
    ap.add_argument("--open", action="store_true", help="only check that KiCad (5.1 or later) opens the results")
    ap.add_argument("boards", nargs="*", type=Path)
    args = ap.parse_args()
    boards = args.boards or [
        ROOT / "tests/engineering/fixtures/via_everything_v9.kicad_pcb",
        *sorted((ROOT / "tests/engineering/real").glob("*.kicad_pcb")),
    ]
    with ProcessPoolExecutor(max_workers=4) as pool:  # every board gets a KiCad container of its own
        results = list(pool.map(compare_board, boards, repeat(args.image), repeat(args.open)))
    for text, _, _ in results:
        print(text)
    edits, failures = sum(r[1] for r in results), sum(r[2] for r in results)
    print(f"{edits} edits compared with KiCad, {failures} differences")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
