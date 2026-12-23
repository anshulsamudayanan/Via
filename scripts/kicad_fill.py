"""Have KiCad fill the zones of real boards as VIA does, and check what comes out with KiCad itself.

For every board the KiCad service fills the zones twice, which must give the same file (``via_api.eda.fill_zones``,
the way saving in Studio does it: bundled, filled, put into the original file and verified in VIA's sandbox). Then a
KiCad of your choice opens the file. It must find the copper VIA finds in it, and no more missing connections than in
the board as it came.

Needs Docker, the service (``docker compose up -d eda``) and boards (``scripts/fetch_real_fixtures.py``)::

    .venv/bin/python scripts/kicad_fill.py [--service http://127.0.0.1:8100] [--open kicad/kicad:9.0.6] BOARD...

Use the version that wrote the boards. A newer one is fine too, except for KiCad 5 boards: KiCad 5 draws the edge of a
fill with a pen, and later versions turn that into copper of another shape when they open the file.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from via_api.config import Settings
from via_api.eda import fill_zones
from via_api.parsing.sandbox import SandboxLimits
from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.models import Zone

#: Runs inside KiCad: the filled copper of each zone, and how many connections are missing.
READ = r"""
import json, sys
import pcbnew
out = {}
name = pcbnew.BOARD.GetStandardLayerName if hasattr(pcbnew, "ZONE") else None  # not in KiCad 5: files have their own
for path in sys.argv[2:]:
    board = pcbnew.LoadBoard(path)
    zones = list(board.Zones()) if hasattr(board, "Zones") else [board.GetArea(i) for i in range(board.GetAreaCount())]
    pieces = []
    for zone in zones:
        found = []
        for layer in zone.GetLayerSet().Seq():
            try:
                copper = zone.GetFilledPolysList(layer)
            except TypeError:  # KiCad 5: a zone has one layer
                copper = zone.GetFilledPolysList()
            for i in range(copper.OutlineCount()):
                line = copper.Outline(i)
                points = [line.CPoint(k) for k in range(line.PointCount())]
                found.append([(name or board.GetLayerName)(layer), [[p.x, p.y] for p in points]])
        pieces.append(found)
    net = board.GetConnectivity()
    net.RecalculateRatsnest()
    try:
        missing = net.GetUnconnectedCount(False)
    except TypeError:
        missing = net.GetUnconnectedCount()
    out[path] = {"zones": pieces, "missing": missing}
json.dump(out, open(sys.argv[1], "w"))
"""


def in_kicad(image: str, folder: Path, names: list[str]) -> dict[str, Any]:
    (folder / "read.py").write_text(READ)
    script = (
        'for p in python3 python; do $p -c "import pcbnew" 2>/dev/null && exec $p /w/read.py /w/out.json "$@"; done'
    )
    cmd = ["docker", "run", "--rm", "--network", "none", "-u", "root", "-e", "HOME=/tmp", "-v", f"{folder}:/w",
           image, "sh", "-c", script, "sh", *(f"/w/{n}" for n in names)]  # fmt: skip
    done = subprocess.run(cmd, capture_output=True, text=True, check=False)  # noqa: S603
    if not (folder / "out.json").exists():
        raise SystemExit(f"{image} couldn't read the boards: {done.stderr[-2000:]}")
    return json.loads((folder / "out.json").read_text())


def same(zone: Zone, kicads: list[Any]) -> bool:
    """The same pieces of copper. VIA keeps their corners in steps of 0.1 µm, KiCad in nanometres."""
    vias = sorted((f.layer, [v * 1e6 for p in f.corners() for v in p]) for f in zone.fills or [])
    kicads = sorted((layer, [v for p in points for v in p]) for layer, points in kicads)
    if [(layer, len(path)) for layer, path in vias] != [(layer, len(path)) for layer, path in kicads]:
        return False
    pairs = zip(vias, kicads, strict=True)
    return all(abs(v - k) <= 51 for (_, a), (_, b) in pairs for v, k in zip(a, b, strict=True))


def check(path: Path, service: str, image: str) -> list[str]:
    data, limits = path.read_bytes(), SandboxLimits(timeout_seconds=60, memory_bytes=3 * 1024**3)
    start = time.monotonic()
    made = fill_zones(data, path.name, Settings(eda_url=service), limits)
    took = time.monotonic() - start
    if made.data is None:
        return [made.problem]
    problems = []
    if fill_zones(made.data, path.name, Settings(eda_url=service), limits).data != made.data:
        problems.append("filling it again gave other copper")
    zones = KiCadAdapter().parse(made.data, filename="board.kicad_pcb").zones
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        (folder / "before.kicad_pcb").write_bytes(data)
        (folder / "after.kicad_pcb").write_bytes(made.data)
        read = in_kicad(image, folder, ["before.kicad_pcb", "after.kicad_pcb"])
    before, after = read["/w/before.kicad_pcb"], read["/w/after.kicad_pcb"]
    if len(zones) != len(after["zones"]) or not all(map(same, zones, after["zones"])):
        problems.append("KiCad finds other copper in the file than VIA")
    if after["missing"] > before["missing"]:
        problems.append(f"{after['missing']} connections are missing instead of {before['missing']}")
    corners = sum(len(pts) for z in after["zones"] for _, pts in z)
    print(f"{path.name}: {len(zones)} zones, {corners:,} corners of copper, {after['missing']} connections missing, "
          f"filled by KiCad {made.kicad_version} in {took:.1f} s")  # fmt: skip
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("boards", nargs="+", type=Path)
    parser.add_argument("--service", default="http://127.0.0.1:8100")
    parser.add_argument("--open", default="kicad/kicad:9.0.6", metavar="IMAGE")
    args = parser.parse_args()
    failed = {p.name: problems for p in args.boards if (problems := check(p, args.service, args.open))}
    for name, problems in failed.items():
        print(f"{name}: {'; '.join(problems)}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
