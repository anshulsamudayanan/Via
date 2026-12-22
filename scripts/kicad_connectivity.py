"""Ask KiCad how many connections are missing when tracks and vias are taken off real boards.

Writes ``tests/engineering/fixtures/kicad_connectivity.json``, which the engine's connectivity
(``tests/engineering/test_connectivity.py``) and the browser's (``apps/web/lib/studio/connectivity.test.ts``)
are both held to. The file has KiCad's counts and digests only, nothing of the boards themselves.

Needs Docker, a KiCad 9 image and the real boards (``scripts/fetch_real_fixtures.py``)::

    .venv/bin/python scripts/kicad_connectivity.py [--image kicad/kicad:9.0.6]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from via_pcb.models import PCBDesign
from via_pcb.patch import parse_with_spans, patch_board

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests/engineering/fixtures/kicad_connectivity.json"
#: What to take away: ``[n, k]`` removes every object whose place in the file, divided by n, leaves k. ``nets`` limits
#: that to nets picked the same way from the board's list, or to those with a filled zone. KiCad reports at most 499.
VARIANTS: dict[str, dict[str, Any]] = {
    "as_is": {},
    "a_few": {"tracks": [17, 3], "vias": [11, 3]},
    "some_vias": {"vias": [5, 1]},
    "no_vias": {"vias": [1, 0], "nets": [3, 1]},
    "bare": {"tracks": [1, 0], "vias": [1, 0], "nets": [6, 4]},
    "poured": {"tracks": [1, 0], "vias": [3, 0], "nets": "filled"},
}


def taken(design: PCBDesign, recipe: dict[str, Any]) -> dict[str, list[Any]]:
    """The tracks and vias a recipe removes."""
    pick = recipe.get("nets", [1, 0])
    if pick == "filled":
        nets = {z.net for z in design.zones if z.filled}
    else:
        nets = {net.name for i, net in enumerate(design.nets) if i % pick[0] == pick[1]}
    return {
        what: [
            o for i, o in enumerate(getattr(design, what)) if i % recipe[what][0] == recipe[what][1] and o.net in nets
        ]
        for what in ("tracks", "vias")
        if what in recipe
    }


def digest(missing: dict[str, int]) -> str:
    """One value for the missing connections of every net, so a test compares all of them."""
    lines = "\n".join(f"{net}\t{n}" for net, n in sorted(missing.items()) if n)
    return hashlib.sha256(lines.encode()).hexdigest()[:16]


def kicad_counts(report: Path, names: dict[str, str]) -> dict[str, int]:
    """Missing connections by net; ``names`` turns the way KiCad shows a net into its name in the file."""
    nets: Counter[str] = Counter()
    items = json.loads(report.read_text())["unconnected_items"]
    if len(items) >= 499:
        raise SystemExit(f"{report.stem}: more missing connections than KiCad reports; take less away")
    for item in items:
        found = re.search(r"\[(.+?)\](?= |$)", item["items"][0]["description"])
        if found is None:
            raise SystemExit(f"no net in {item}")
        nets[names[found.group(1)]] += 1
    return dict(nets)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--image", default="kicad/kicad:9.0.6")
    args = ap.parse_args()
    boards = sorted((ROOT / "tests/engineering/real").glob("*.kicad_pcb"))
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        names: dict[str, dict[str, str]] = {}
        for board in boards:
            data = board.read_bytes()
            text, root, design = parse_with_spans(data)
            names[board.stem] = {n.name.replace("{slash}", "/"): n.name for n in design.nets}
            for name, take in VARIANTS.items():
                changes = [
                    {"kind": f"remove_{what[:-1]}", "target": {"id": o.id}, "after": {}}
                    for what, objects in taken(design, take).items()
                    for o in objects
                ]
                result = patch_board(data, changes, design=design, parsed=(text, root))
                assert not result.refused, result.refused[:3]
                (work / f"{board.stem}~{name}.kicad_pcb").write_bytes(result.data)

        def drc(file: Path) -> tuple[str, dict[str, int]]:
            at = f"/w/{file.stem}"
            # As root, or kicad-cli writes no report into the mounted folder.
            cmd = [
                "docker",
                "run",
                "--rm",
                "-u",
                "root",
                "--network",
                "none",
                "-v",
                f"{work}:/w",
                args.image,
                "kicad-cli",
            ]
            run = [*cmd, "pcb", "drc", "--format", "json", "--severity-all", "-o", f"{at}.json", f"{at}.kicad_pcb"]
            subprocess.run(run, check=True, capture_output=True)  # noqa: S603
            return file.stem, kicad_counts(file.with_suffix(".json"), names[file.stem.split("~")[0]])

        with ThreadPoolExecutor(4) as pool:
            counts = dict(pool.map(drc, sorted(work.glob("*.kicad_pcb"))))
    out: dict[str, object] = {"kicad": "9.0.6", "variants": VARIANTS, "boards": {}}
    for stem, nets in counts.items():
        board_name, variant = stem.split("~")
        row = {"missing": sum(nets.values()), "nets": len(nets), "digest": digest(nets)}
        out["boards"].setdefault(board_name, {})[variant] = row  # type: ignore[attr-defined]
        print(f"{stem:36} {row}")
    OUT.write_text(json.dumps(out, indent=1) + "\n")


if __name__ == "__main__":
    main()
