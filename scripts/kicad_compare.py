"""Check VIA's edits of footprints, tracks and vias against KiCad itself.

For every board, VIA patches the original file (three passes of turns, flips and moves, one of property
changes, copies and removals, a different operation per footprint, and one that changes or removes every
track and via and adds as many), and KiCad performs the same operations on the original with its own code.
KiCad then opens VIA's file, and both results must agree: footprint, pads and their copper shape, texts with
their justification, drawings, keep-out zones, layers and nets, to within 3 nanometres; tracks and vias exactly.

Needs Docker and a KiCad 9 image::

    .venv/bin/python scripts/kicad_compare.py [--image kicad/kicad:9.0.6] [board.kicad_pcb ...]

Without boards it uses the committed fixture and the real boards, when those have been fetched.

``--open`` checks something simpler that works with any KiCad since 5.1: that it opens VIA's files and
reads the same parts, pads, tracks, vias and nets as VIA does. Use the version that wrote the board, or a newer one.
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

from via_opt.changes import takes_net

from via_pcb.footprint_edit import V6, V8_DNP, V8_FIELDS
from via_pcb.models import Component, LayerKind, PCBDesign, Point, Side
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


def compare_board(board: Path, image: str, only_open: bool) -> tuple[str, int, int]:
    """(report, edits compared, differences) for one board."""
    data = board.read_bytes()
    text, root, design = parse_with_spans(data)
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
            result = patch_board(data, changes, design=design, parsed=(text, root))
            failures += len(result.refused)
            lines += [f"    refused {changes[i]['kind']} {changes[i]['target']}: {why}" for i, why in result.refused]
            (work / f"{n}.kicad_pcb").write_bytes(result.data)
            if only_open:
                expected.append(as_via_reads_it(result.data))
            else:
                job.append({"board": "/w/original.kicad_pcb", "ops": ops})
            job.append({"board": f"/w/{n}.kicad_pcb", "brief": only_open})
        kicad5, out = run_kicad(image, work, job)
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
    return "\n".join(lines), sum(len(changes) for changes, _ in passes), failures


def as_via_reads_it(data: bytes) -> dict[str, Any]:
    """VIA's own parse of a file it wrote, in the form ``kicad_dump.brief`` has for KiCad's."""
    d = parse_with_spans(data)[2]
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
    return {"footprints": footprints, "tracks": lines}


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
