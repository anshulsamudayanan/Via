"""Edit a board with VIA's engine, for lib/studio/edit-parity.test.ts to compare with: its components, its copper, or
its zones, drawings, texts and layers.

Usage: python -I edit_parity.py BOARD parts|copper|board. Prints the parsed objects, the edits, and the engine's result.
With "stdin" the edits are read from there, to see whether the engine takes those that Studio made.
"""

import json
import sys
import uuid
from pathlib import Path
from typing import Any

from via_opt.board_objects import graphic_state, text_state, zone_state
from via_opt.changes import Change, _track_state, _via_state, apply, moves_copper, own_edges, resolve, takes_net

from via_pcb.adapters.kicad import KiCadAdapter
from via_pcb.drawing_edit import V8_NETS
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


def _uuid(k: int) -> str:
    return str(uuid.UUID(int=(0xB0A2D << 108) + k, version=4))


def _moved(ring: list[list[float]], dx: float, dy: float) -> list[list[float]]:
    return [[round(x + dx, 6), round(y + dy, 6)] for x, y in ring]


def board_changes(design: PCBDesign, copper: list[str], nets: list[str]) -> list[tuple[str, str, dict[str, Any]]]:
    """Moves, reshapes, refills, relayers, removes and copies the board's own objects, and adds copper layers."""
    version = int(design.source.format_version or 0)
    v6 = version >= V6
    known = {la.name for la in design.layers}
    front, back = (f"{s}.SilkS" if f"{s}.SilkS" in known else f"{s}.Cu" for s in "FB")
    changes: list[tuple[str, str, dict[str, Any]]] = []
    for k, z in enumerate(design.zones):
        state = {n: v for n, v in zone_state(z).items() if v is not None}
        after: dict[str, Any] = {"outline": _moved(state["outline"], 0.25 * k, -0.5)}
        after["holes"] = [_moved(h, 0.25 * k, -0.5) for h in state["holes"]]
        if k % 3 == 1 and not z.arcs:  # a corner more, on the last edge
            (x1, y1), (x2, y2) = after["outline"][-1], after["outline"][0]
            after["outline"].append([round((x1 + x2) / 2, 6), round((y1 + y2) / 2, 6)])
        if not z.keepout:
            after |= {"clearance": 0.3, "priority": k, "thermal_gap": 0.4, "thermal_bridge": 0.6}
            if set(z.layers) <= set(copper):
                after["net"] = nets[k % len(nets)] if nets and k % 4 else ""
        elif k % 2:
            after["keepout"] = {n: not v for n, v in state["keepout"].items() if v6 or n in {"tracks", "vias"}}
            after["keepout"] = {**dict.fromkeys(state["keepout"], True), **after["keepout"]}
        if v6:
            after |= {"name": f"zone {k}", "locked": not z.locked}
        if k % 5 == 4:
            changes.append(("remove_zone", z.id, {}))
        else:
            changes.append(("edit_zone", z.id, after))
        if z.keepout:
            continue
        new = {n: v for n, v in state.items() if v6 or n not in {"name", "locked", "islands"}}
        changes.append(("add_zone", _uuid(k), {**new, "outline": _moved(state["outline"], 3, 3), "holes": []}))
    box = design.bbox
    x, y = (box.min_x, box.min_y) if box else (0.0, 0.0)
    ring = [[x, y], [x + 8, y], [x + 8, y + 6], [x, y + 6]]
    hole = [[x + 2, y + 2], [x + 4, y + 2], [x + 4, y + 4], [x + 2, y + 4]]
    changes.append(("add_zone", _uuid(900), {"outline": ring, "holes": [hole], "layers": copper[:1]}))
    rules = {"tracks": False, "vias": False, "pads": True, "copper_pour": True, "footprints": True}
    changes.append(("add_zone", _uuid(901), {"outline": ring, "holes": [hole], "layers": copper, "keepout": rules}))

    drawings = [*own_edges(design), *design.graphics]
    for k, g in enumerate(drawings[:: len(drawings) // MOST + 1]):
        state = graphic_state(g)
        after = {"points": _moved(state["points"], 0.5, 0.125 * (k % 5))}
        if g.kind == "circle" and k % 2:
            after["points"][1][0] = round(after["points"][1][0] + 0.75, 6)
        if g.kind == "polygon" and not g.arcs and k % 2:
            after["points"].append([after["points"][-1][0], round(after["points"][-1][1] + 0.5, 6)])
        if k % 3 == 1:
            after["width"] = round(g.width + 0.05, 6)
        if k % 7 == 2:
            after["layer"] = "Edge.Cuts" if g.layer != "Edge.Cuts" else front
        if v6 and g.kind in {"rect", "circle", "polygon"} and k % 2:
            after |= {"filled": not g.filled, "width": 0.2}
        if v6 and k % 4 == 1:
            after["locked"] = not g.locked
        changes.append(("remove_graphic", g.id, {}) if k % 11 == 5 else ("edit_graphic", g.id, after))
        if k % 6 == 0:
            new = {n: v for n, v in state.items() if n not in ({"net"} if v6 else {"net", "locked", "filled"})}
            changes.append(("add_graphic", _uuid(1000 + k), {**new, "points": _moved(state["points"], -4, 2)}))
    on = {"layer": copper[0], "width": 0.3} | ({"net": nets[0]} if version >= V8_NETS and nets else {})
    changes.append(("add_graphic", _uuid(990), {"shape": "line", "points": [[x, y], [x + 5, y + 5]], **on}))
    arc = [[x, y], [x + 1, y + 1], [x + 2, y]]
    changes.append(("add_graphic", _uuid(991), {"shape": "arc", "points": arc, "width": 0.1, "layer": "Edge.Cuts"}))

    for k, t in enumerate(design.texts):
        state = {n: v for n, v in text_state(t).items() if v is not None}
        after = {"x": round(state["x"] + 1, 6), "y": state["y"], "rotation": 30.0 * (k % 12), "text": f"text {k}\nmore"}
        after |= {"width": 1.5, "height": 1.25, "align": "left", "valign": "bottom", "mirrored": not t.mirrored}
        if k % 3 == 1:
            after = {"bold": not t.bold, "italic": not t.italic, "layer": back, "thickness": 0.2}
        changes.append(("remove_text", t.id, {}) if k % 5 == 3 else ("edit_text", t.id, after))
        new = {n: v for n, v in state.items() if n != "locked"} | {"thickness": 0.15}
        changes.append(("add_text", _uuid(2000 + k), {**new, "text": "~{COPY} of it"}))
    label = {"text": "Made here", "x": x, "y": y, "layer": front, "width": 1, "height": 1, "thickness": 0.15}
    changes.append(("add_text", _uuid(2999), label))

    if len(copper) < 32:
        changes.append(("set_copper_layer_count", "stackup", {"count": len(copper) + 2}))
        changes.append(
            ("add_zone", _uuid(902), {"outline": ring, "layers": [f"In{len(copper) - 1}.Cu"], "priority": 7})
        )
    if v6:
        changes.append(("edit_layer", copper[0], {"user_name": "Top side", "type": "power"}))
        changes.append(("edit_layer", "Edge.Cuts", {"user_name": "Outline"}))
    changes.append(("fill_zones", "zones", {}))
    return changes


def main() -> None:
    path = Path(sys.argv[1])
    design = KiCadAdapter().parse(path.read_bytes(), filename=path.name)
    copper = LayerFlip(design.layers).copper
    nets = [n.name for n in design.nets if n.name]
    if sys.argv[2] == "copper":
        changes = copper_changes(design, list(copper), nets)
    elif sys.argv[2] == "board":
        changes = board_changes(design, list(copper), nets)
    elif sys.argv[2] == "stdin":
        changes = [(e["kind"], e["target"]["id"], e["after"]) for e in json.load(sys.stdin)]
    else:
        design.tracks, design.vias, design.zones = [], [], []  # not edited here, and slow to copy
        changes = part_changes(design, set(copper), nets)

    whole = {"set_copper_layer_count": "stackup"}
    out = [
        Change(
            kind=kind,
            target={"kind": whole.get(kind, kind.split("_")[1]), "id": tid},
            before={},
            after=after,
            reason="",
        )
        for kind, tid, after in changes
    ]
    out = resolve(design, out)  # as saving does: refuses what the file can't hold
    after_edit = apply(design, out)

    def objects(d: PCBDesign) -> dict[str, Any]:
        return d.model_dump(
            mode="json", include={"components", "tracks", "vias", "zones", "graphics", "texts", "outline", "layers"}
        )

    json.dump(
        {
            "nets": [n.name for n in design.nets],
            "before": objects(design),
            "takes_net": [[takes_net(p, set(copper)) for p in c.pads] for c in design.components],
            "edits": [{"kind": c.kind, "target": c.target.model_dump(), "after": c.after} for c in out],
            "after": objects(after_edit),
            "source": {"format_version": design.source.format_version},
            "moves_copper": [moves_copper(design, [c]) for c in out],
        },
        sys.stdout,
    )


main()
