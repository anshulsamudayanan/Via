"""Edit a board with VIA's engine, for lib/studio/edit-parity.test.ts to compare with: its components, or its copper.

Usage: python -I edit_parity.py BOARD parts|copper. Prints the parsed objects, the edits, and the engine's result.
"""

import json
import sys
import uuid
from pathlib import Path
from typing import Any

from via_opt.changes import Change, _track_state, _via_state, apply, resolve, takes_net

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.footprint_edit import V6, V8_DNP, LayerFlip
from via_pcb.models import PCBDesign

#: As many tracks, and as many vias, are edited at most: all kinds of edits turn up long before that.
MOST = 600


def copper_changes(design: PCBDesign, copper: list[str], nets: list[str]) -> list[tuple[str, str, dict[str, Any]]]:
    """Moves, widens, reconnects, locks, removes and copies tracks and vias from all over the board."""
    changes: list[tuple[str, str, dict[str, Any]]] = []

    def edit(kind: str, k: int, tid: str, state: dict[str, Any], after: dict[str, Any]) -> None:
        if k % 4 == 0:
            after["net"] = nets[k % len(nets)] if nets and k % 8 else ""
        if k % 5 == 0:
            after["locked"] = not state["locked"]
        if k % 7 == 3:
            changes.append((f"remove_{kind}", tid, {}))
        elif after:
            changes.append((f"edit_{kind}", tid, after))
        if k % 6 == 0:
            new = {n: v for n, v in {**state, **after}.items() if v is not None}
            changes.append(
                (f"add_{kind}", str(uuid.UUID(int=(0xED17 << 112) + ((kind == "via") << 64) + k, version=4)), new)
            )

    for k, t in enumerate(design.tracks[:: len(design.tracks) // MOST + 1]):
        state = _track_state(t)
        start, end = state["start"], state["end"]
        after: dict[str, Any] = {}
        if t.kind != "arc":
            if k % 2:
                after["start"] = {"x": round(start["x"] + 0.013 * (k % 11), 6), "y": round(start["y"] - 0.37, 6)}
            if k % 3:
                after["end"] = {"x": end["x"], "y": round(end["y"] + 0.017 * (k % 13), 6)}
        if k % 3 == 1:
            after["width"] = round(t.width * 1.1, 6)
        if k % 3 == 0:
            after["layer"] = copper[(copper.index(t.layer) + 1) % len(copper)]
        edit("track", k, t.id, state, after)
    for k, v in enumerate(design.vias[:: len(design.vias) // MOST + 1]):
        after = {"x": round(v.position.x + 0.11 * (k % 5), 6), "y": v.position.y} if k % 2 else {}
        if k % 3 == 1:
            after |= {"diameter": round(v.diameter + 0.1, 6), "drill": round(v.drill + 0.05, 6)}
        edit("via", k, v.id, _via_state(v), after)
    return changes


def part_changes(design: PCBDesign, copper: set[str], nets: list[str]) -> list[tuple[str, str, dict[str, Any]]]:
    version = int(design.source.format_version or 0)
    changes: list[tuple[str, str, dict[str, Any]]] = []
    for k, c in enumerate(design.components):
        x, y = round(c.position.x + 0.37 * k, 6), round(c.position.y - 0.11 * k, 6)
        after = {"x": x, "y": y, "reference": f"X{k}"}
        if k % 4 != 1:
            after["rotation"] = [0.0, 90.0, 37.5, 180.0, -90.0, 12.345, 359.5][k % 7]
        if k % 3 == 0:
            after["side"] = "top" if c.side == "bottom" else "bottom"
        if k % 2:
            after |= {"locked": not c.locked, "value": f"value {k}"}
        if version >= V6:
            after["flags"] = {"exclude_from_bom": bool(k % 2)} | ({"dnp": k % 5 == 0} if version >= V8_DNP else {})
            after["properties"] = {"MPN": f"part {k}", "Not there": None}
        connected = [str(i) for i, p in enumerate(c.pads) if takes_net(p, copper)]
        after["pad_nets"] = dict(zip(connected, [None, nets[k % len(nets)]], strict=False)) if nets else {}
        changes.append(("edit_component", c.id, after))
        if k % 5 == 0:
            copy = {"copy_of": c.id, "side": "bottom", "rotation": 45.0} | after | {"reference": f"Y{k}"}
            changes.append(("add_component", f"00000000-0000-4000-8000-{k:012d}", copy))
    return changes


def main() -> None:
    path = Path(sys.argv[1])
    design = KiCadAdapter().parse(path.read_bytes(), filename=path.name)
    copper = LayerFlip(design.layers).copper
    nets = [n.name for n in design.nets if n.name]
    if sys.argv[2] == "copper":
        changes = copper_changes(design, list(copper), nets)
    else:
        design.tracks, design.vias, design.zones = [], [], []  # not edited here, and slow to copy
        changes = part_changes(design, set(copper), nets)

    out = [
        Change(kind=kind, target={"kind": kind.split("_")[1], "id": tid}, before={}, after=after, reason="")
        for kind, tid, after in changes
    ]
    out = resolve(design, out)  # as saving does: refuses what the file can't hold
    after_edit = apply(design, out)

    def objects(d: PCBDesign) -> dict[str, Any]:
        return d.model_dump(mode="json", include={"components", "tracks", "vias", "zones"})

    json.dump(
        {
            "layers": [la.model_dump(mode="json") for la in design.layers],
            "nets": [n.name for n in design.nets],
            "before": objects(design),
            "takes_net": [[takes_net(p, set(copper)) for p in c.pads] for c in design.components],
            "edits": [{"kind": c.kind, "target": c.target.model_dump(), "after": c.after} for c in out],
            "after": objects(after_edit),
        },
        sys.stdout,
    )


main()
