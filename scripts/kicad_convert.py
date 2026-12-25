"""Ask KiCad what it makes of boards that VIA converted: whether it opens them, what it counts and checks, and whether
their copper is the copper of the original.

VIA converts each board and says where the original has copper, by layer and net. KiCad adds up both, that and what it
reads from the converted file, and compares the areas. For EAGLE boards VIA's conversion is also compared with KiCad
10's own import. What is expected to differ is in docs/ENGINEERING.md, "Converting to KiCad".

Needs Docker and, for the real board, ``scripts/fetch_real_fixtures.py``::

    .venv/bin/python scripts/kicad_convert.py [board.brd board.xml ...] [--images kicad/kicad:9.0.6 kicad/kicad:10.0]
"""

from __future__ import annotations

import argparse
import io
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from via_opt.export import convert_board  # noqa: E402

from tests.engineering.kicad_reading import compare  # noqa: E402
from via_pcb import PCBDesign, parse_pcb  # noqa: E402
from via_pcb.analysis.shapes import copper_shapes  # noqa: E402

FIXTURES = ROOT / "tests/engineering/fixtures"
BOARDS = [
    FIXTURES / "via_reference_v9.brd",
    FIXTURES / "via_reference_c.xml",
    FIXTURES / "altium/LDO-PCB.cvg",
    *sorted((FIXTURES / "kicad_ipc2581").glob("*.xml")),
    *sorted((ROOT / "tests/engineering/real").glob("*.brd")),
]

#: Runs in KiCad's container: ``check.py board.kicad_pcb copper.json``.
CHECK = '''
import collections, json, sys
import pcbnew
board = pcbnew.LoadBoard(sys.argv[1])
NM, FINE = 1e6, 1000  # nanometres in a millimetre, and how far a line may be from the arc it stands for
at = lambda p: pcbnew.VECTOR2I(round(p[0] * NM), round(p[1] * NM))
scratch = pcbnew.BOARD()

def drawn(shape, polygon, layer=pcbnew.F_Cu):
    shape.TransformShapeToPolygon(polygon, layer, 0, FINE, pcbnew.ERROR_INSIDE)

def ring(points):
    line = pcbnew.SHAPE_LINE_CHAIN()
    for p in points:
        line.Append(at(p))
    line.SetClosed(True)
    return line

def original(points, width, polygon):
    """What VIA says: a dot, a line or an area, drawn with a round pen."""
    if len(points) == 1:
        shape = pcbnew.PCB_SHAPE(scratch, pcbnew.SHAPE_T_CIRCLE)
        shape.SetCenter(at(points[0])); shape.SetEnd(at((points[0][0] + width / 2, points[0][1])))
        shape.SetWidth(0); shape.SetFilled(True)
    elif len(points) == 2:
        shape = pcbnew.PCB_TRACK(scratch)
        shape.SetStart(at(points[0])); shape.SetEnd(at(points[1])); shape.SetWidth(round(width * NM))
    elif not width:
        polygon.AddOutline(ring(points)); return
    else:
        area = pcbnew.SHAPE_POLY_SET(); area.AddOutline(ring(points))
        shape = pcbnew.PCB_SHAPE(scratch, pcbnew.SHAPE_T_POLY)
        shape.SetPolyShape(area); shape.SetWidth(round(width * NM)); shape.SetFilled(True)
    drawn(shape, polygon)

ours, theirs = (collections.defaultdict(pcbnew.SHAPE_POLY_SET) for _ in range(2))
for layer, net, points, width in json.load(open(sys.argv[2])):
    original(points, width, ours[layer, net])
copper = [n for n in range(pcbnew.PCB_LAYER_ID_COUNT) if board.IsLayerEnabled(n) and pcbnew.IsCopperLayer(n)]
pads = [p for f in board.GetFootprints() for p in f.Pads()]
drawings = [d for d in board.GetDrawings() if d.GetClass() == "PCB_SHAPE"]
for layer in copper:
    name = board.GetStandardLayerName(layer)
    for p in pads:
        if p.IsOnLayer(layer) and p.FlashLayer(layer) and p.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
            drawn(p, theirs[name, p.GetNetname()], layer)
    for o in [*board.GetTracks(), *drawings]:
        if o.IsOnLayer(layer):
            drawn(o, theirs[name, o.GetNetname()], layer)
    for z in board.Zones():
        if not z.GetIsRuleArea() and z.HasFilledPolysForLayer(layer):
            theirs[name, z.GetNetname()].Append(z.GetFilledPolysList(layer))
found = []
for key in sorted({*ours, *theirs}):
    areas = []
    for side in (ours, theirs):
        side[key].Simplify(); areas.append(side[key].Area() / NM / NM)
    # Two readings of the same round shape differ by up to half a percent.
    if key[1] and abs(areas[0] - areas[1]) > max(0.006 * areas[0], 0.02):
        found.append([*key, *(round(a, 3) for a in areas)])
tracks = [t.GetClass() for t in board.GetTracks()]
nets = len([k for k in ours if k[1]])
print("ANSWER" + json.dumps({"version": pcbnew.GetBuildVersion(), "differ": found, "nets": nets,
    "counts": {"components": len(board.GetFootprints()), "pads": len(pads), "vias": tracks.count("PCB_VIA"),
               "tracks": len(tracks) - tracks.count("PCB_VIA"), "zones": len(board.Zones())}}))
'''


def copper_of(d: PCBDesign) -> list[tuple[str, str, list[tuple[float, float]], float]]:
    """Layer, net, points and the width of the round pen, for everything on copper."""
    copper = {la.name for la in d.layers if la.kind == "copper"}
    out = [(s.layer, s.net or "", list(s.core), 2 * s.radius) for s in copper_shapes(d)]
    for g in d.graphics:
        points = [(p.x, p.y) for p in g.points]
        if g.layer not in copper or not g.net:
            continue
        if g.kind == "circle":
            (x, y), (x2, y2) = points
            out.append((g.layer, g.net, points[:1], 2 * ((x2 - x) ** 2 + (y2 - y) ** 2) ** 0.5 + g.width))
        elif g.filled:
            (x1, y1), (x2, y2) = points[0], points[-1]
            ring = [(x1, y1), (x2, y1), (x2, y2), (x1, y2)] if g.kind == "rect" else points
            out.append((g.layer, g.net, ring, g.width))
    out += [(f.layer, z.net or "", f.corners(), f.stroke) for z in d.zones for f in z.fills or []]
    return out


def docker(image: str, work: Path, *command: str) -> str:
    run = ["docker", "run", "--rm", "--network", "none", "-v", f"{work}:/work", "-w", "/work", image, *command]
    done = subprocess.run(run, capture_output=True, text=True, timeout=600)  # noqa: S603
    if done.returncode:
        raise SystemExit(f"{image}: {done.stderr[-2000:]}")
    return done.stdout


def ask(image: str, work: Path, board: Path, counted: dict[str, int], name: str) -> str:
    answer = docker(image, work, "python3", "check.py", str(board.relative_to(work)), f"{board.stem}.json")
    said = json.loads(next(line for line in answer.splitlines() if line.startswith("ANSWER"))[6:])
    report = f"{board.stem}-{image.rsplit(':')[-1]}-drc.json"
    docker(image, work, "kicad-cli", "pcb", "drc", "--format", "json", "--severity-all", "-o", report,
           str(board.relative_to(work)))  # fmt: skip
    drc = json.loads((work / report).read_text())
    errors = Counter(v["type"] for v in drc["violations"] if v["severity"] == "error")
    lines = [f"{name}, KiCad {said['version'].split('-')[0]}: opens"]
    lines += [f"  counts {n} {what}, VIA {counted[what]}" for what, n in said["counts"].items() if n != counted[what]]
    lines.append(f"  copper of {said['nets']} nets on their layers, {len(said['differ'])} differ")
    lines += [f"    {net} on {layer}: {a} mm² in the original, {b} mm² now" for layer, net, a, b in said["differ"][:8]]
    lines.append(f"  design rule check: {dict(errors) or 'no errors'}, {len(drc['unconnected_items'])} not connected")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("boards", nargs="*", type=Path, help="boards of other tools; without any, the fixtures")
    ap.add_argument("--images", nargs="+", default=["kicad/kicad:9.0.6", "kicad/kicad:10.0"])
    args = ap.parse_args()
    with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(3) as pool:
        work = Path(folder)
        work.chmod(0o777)  # KiCad runs as another user in its container
        (work / "check.py").write_text(CHECK)
        todo = defaultdict(list)
        for i, path in enumerate(args.boards or BOARDS):
            data = path.read_bytes()
            done = convert_board(data, path.name)
            home = work / str(i)
            home.mkdir(mode=0o777)
            if done.filename.endswith(".zip"):
                zipfile.ZipFile(io.BytesIO(done.data)).extractall(home)
            else:
                (home / done.filename).write_bytes(done.data)
            board = next(home.rglob("*.kicad_pcb"))
            now = board.rename(board.with_stem(f"board{i}"))
            for side in board.parent.glob(f"{board.stem}.*"):
                side.rename(side.with_stem(f"board{i}"))
            before, after = parse_pcb(data, filename=path.name), parse_pcb(now)
            (work / f"board{i}.json").write_text(json.dumps(copper_of(before)))
            counted = {"components": len(after.components), "pads": after.stats.pad_count, "vias": len(after.vias),
                       "tracks": len(after.tracks), "zones": len(after.zones)}  # fmt: skip
            todo[path] = [pool.submit(ask, image, work, now, counted, path.name) for image in args.images]
            if path.suffix == ".brd":
                shutil.copy(path, work / f"import{i}.brd")
                todo[path].append(pool.submit(imported, args.images[-1], work, i, after))
        for answers in todo.values():
            print("\n".join(a.result() for a in answers))
    return 0


def imported(image: str, work: Path, i: int, ours: PCBDesign) -> str:
    docker(
        image, work, "kicad-cli", "pcb", "import", "--format", "eagle", "-o", f"import{i}.kicad_pcb", f"import{i}.brd"
    )
    lines = compare(ours, parse_pcb(work / f"import{i}.kicad_pcb"))
    return "\n".join(
        [f"  against KiCad's own import: {len(lines)} differences", *(f"    {line}" for line in lines[:12])]
    )


if __name__ == "__main__":
    sys.exit(main())
