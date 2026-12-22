"""Ask KiCad which tracks and vias of real boards are too close to something, also with stricter rules and moved copper.

Writes ``tests/engineering/fixtures/kicad_clearance.json``, which Studio's spacing rules
(``apps/web/lib/studio/clearance.test.ts``) are held to. The file has KiCad's counts and digests only, nothing of the
boards themselves. KiCad 5 boards are left out: their objects have no ids to compare by.

Needs Docker, a KiCad 9 image and the real boards (``scripts/fetch_real_fixtures.py``)::

    .venv/bin/python scripts/kicad_clearance.py [--image kicad/kicad:9.0.6]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from via_pcb.models import PCBDesign
from via_pcb.patch import parse_with_spans, patch_board

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests/engineering/fixtures/kicad_clearance.json"
#: ``rules`` and ``clearance`` (a factor for that of every net class) change the project. ``tracks`` and ``vias`` move
#: and widen every object whose place in the file, divided by n, leaves k. Nothing is moved so far that it touches
#: another net: KiCad would give it that net. It reports at most 199 or 499 violations of a kind.
VARIANTS: dict[str, dict[str, Any]] = {
    "as_is": {},
    "stricter": {
        "rules": {"min_hole_clearance": 0.46, "min_copper_edge_clearance": 0.9, "min_hole_to_hole": 0.7},
        "clearance": 1.05,
    },
    "moved": {
        "tracks": {"pick": [9, 4], "by": [0.05, 0.03], "wider": 0.04},
        "vias": {"pick": [7, 2], "by": [0.07, -0.05], "wider": 0.05},
    },
}
#: The violations that Studio looks for as well.
KINDS = {
    "clearance",
    "copper_edge_clearance",
    "hole_clearance",
    "hole_to_hole",
    "holes_co_located",
    "items_not_allowed",
    "shorting_items",
    "tracks_crossing",
}


def moved(design: PCBDesign, recipe: dict[str, Any]) -> list[dict[str, Any]]:
    """The changes that a recipe makes to tracks and vias."""

    def picked(what: str) -> list[Any]:
        n, k = recipe[what]["pick"] if what in recipe else (1, 1)
        return [o for i, o in enumerate(getattr(design, what)) if i % n == k]

    def by(what: str, p: Any) -> dict[str, float]:
        dx, dy = recipe[what]["by"]
        return {"x": round(p.x + dx, 6), "y": round(p.y + dy, 6)}

    out = []
    for t in picked("tracks"):
        after: dict[str, Any] = {"width": round(t.width + recipe["tracks"]["wider"], 6)}
        if t.kind != "arc":
            after |= {"start": by("tracks", t.start), "end": by("tracks", t.end)}
        out.append({"kind": "edit_track", "target": {"id": t.id}, "after": after})
    for v in picked("vias"):
        after = by("vias", v.position) | {"diameter": round(v.diameter + recipe["vias"]["wider"], 6)}
        out.append({"kind": "edit_via", "target": {"id": v.id}, "after": after})
    return out


def project(text: str, recipe: dict[str, Any]) -> str:
    """The board's own project with a recipe's rules, and none of these violations left out."""
    doc = json.loads(text)
    settings = doc["board"]["design_settings"]
    settings["rules"].update(recipe.get("rules", {}))
    settings["rule_severities"].update(dict.fromkeys(KINDS, "error"))
    settings["drc_exclusions"] = []
    for c in doc["net_settings"]["classes"]:
        c["clearance"] = round(c["clearance"] * recipe.get("clearance", 1), 6)
    return json.dumps(doc)


def involved(report: Path, design: PCBDesign) -> tuple[list[str], Counter[str]]:
    """Ids of the tracks and vias that KiCad names in a violation, and how many of each kind it lists.

    Pours are left out: they keep their distance once KiCad fills them again.
    """
    ours, zones = {o.id for o in [*design.tracks, *design.vias]}, {z.id for z in design.zones}
    ids: set[str] = set()
    kinds: Counter[str] = Counter()
    for v in json.loads(report.read_text())["violations"]:
        items = {i["uuid"] for i in v["items"]}
        if v["type"] in KINDS and not items & zones:
            kinds[v["type"]] += 1
            ids |= items & ours
    if any(n in (199, 499) for n in kinds.values()):
        raise SystemExit(f"{report.stem}: more violations than KiCad reports ({dict(kinds)}); be less strict")
    return sorted(ids), kinds


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--image", default="kicad/kicad:9.0.6")
    args = ap.parse_args()
    projects = sorted((ROOT / "tests/engineering/real").glob("*.kicad_pro"))
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        designs: dict[str, PCBDesign] = {}
        for pro in projects:
            data = pro.with_suffix(".kicad_pcb").read_bytes()
            text, root, designs[pro.stem] = parse_with_spans(data)
            for name, recipe in VARIANTS.items():
                changes = moved(designs[pro.stem], recipe)
                result = patch_board(data, changes, design=designs[pro.stem], parsed=(text, root))
                assert not result.refused, result.refused[:3]
                (work / f"{pro.stem}~{name}.kicad_pcb").write_bytes(result.data)
                (work / f"{pro.stem}~{name}.kicad_pro").write_text(project(pro.read_text(), recipe))

        def drc(file: Path) -> tuple[str, list[str], Counter[str]]:
            # As root, or kicad-cli writes no report into the mounted folder.
            box = ["docker", "run", "--rm", "-u", "root", "--network", "none", "-v", f"{work}:/w", args.image]
            check = ["kicad-cli", "pcb", "drc", "--format", "json", "--severity-all", "-o", f"/w/{file.stem}.json"]
            subprocess.run([*box, *check, f"/w/{file.name}"], check=True, capture_output=True)  # noqa: S603
            return file.stem, *involved(file.with_suffix(".json"), designs[file.stem.split("~")[0]])

        with ThreadPoolExecutor(4) as pool:
            found = list(pool.map(drc, sorted(work.glob("*.kicad_pcb"))))
    boards: dict[str, dict[str, Any]] = {}
    for stem, ids, kinds in found:
        board, variant = stem.split("~")
        row = {"objects": len(ids), "digest": hashlib.sha256("\n".join(ids).encode()).hexdigest()[:16]}
        boards.setdefault(board, {})[variant] = row
        print(f"{stem:32} {row} {dict(kinds)}")
    OUT.write_text(json.dumps({"kicad": "9.0.6", "variants": VARIANTS, "boards": boards}, indent=1) + "\n")


if __name__ == "__main__":
    main()
