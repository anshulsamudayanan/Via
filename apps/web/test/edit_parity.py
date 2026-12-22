"""Edit every component of a board with VIA's engine, for lib/studio/edit-parity.test.ts to compare with.

Usage: python -I edit_parity.py BOARD. Prints the parsed components and layers, the edits, and the engine's result.
"""

import json
import sys
from pathlib import Path

from via_opt.changes import Change, apply, resolve, takes_net

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.footprint_edit import V6, V8_DNP, LayerFlip


def main() -> None:
    path = Path(sys.argv[1])
    design = KiCadAdapter().parse(path.read_bytes(), filename=path.name)
    design.tracks, design.vias = [], []  # not edited here, and slow to copy
    version = int(design.source.format_version or 0)
    copper = set(LayerFlip(design.layers).copper)
    nets = [n.name for n in design.nets if n.name]

    changes = []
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

    out = [
        Change(kind=kind, target={"kind": "component", "id": tid}, before={}, after=after, reason="")
        for kind, tid, after in changes
    ]
    out = resolve(design, out)  # as saving does: refuses what the file can't hold
    after_edit = apply(design, out)
    parts = [c.model_dump(mode="json") for c in design.components]
    json.dump(
        {
            "layers": [la.model_dump(mode="json") for la in design.layers],
            "nets": [n.name for n in design.nets],
            "parts": parts,
            "takes_net": [[takes_net(p, copper) for p in c.pads] for c in design.components],
            "edits": [{"kind": c.kind, "id": c.target.id, "after": c.after} for c in out],
            "result": [c.model_dump(mode="json") for c in after_edit.components],
        },
        sys.stdout,
    )


main()
