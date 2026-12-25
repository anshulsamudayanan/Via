"""A new KiCad board from VIA's model, with its project and rules.

Only for boards that came in another format (``via_pcb.convert``): a KiCad board is always edited in its own file
(``via_pcb.patch``), because the model leaves things out. Everything the model holds is written, so reading the result
gives the same model again; ``via_opt.export`` checks that for every board.

The design has to be in KiCad's terms already: its layer names, UUIDs, no more than one shape per pad. The files are
those of KiCad 8, which KiCad 9 and 10 open too.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Iterator
from typing import Any

from via_pcb import geometry as geo
from via_pcb.adapters.kicad import OCTAGON
from via_pcb.drawing_edit import new_drawing, new_text
from via_pcb.footprint_edit import BoardContext, LayerFlip, fmt, quote
from via_pcb.models import (
    Component,
    DesignRules,
    Graphic,
    Pad,
    PadType,
    PCBDesign,
    Side,
    Stackup,
    Text,
    Track,
    Via,
    Zone,
)
from via_pcb.track_edit import new_track, new_via
from via_pcb.zone_edit import new_zone

VERSION = 20240108  # KiCad 8.0

_PAD_TYPES = {
    PadType.SMD: "smd", PadType.THROUGH_HOLE: "thru_hole", PadType.NPTH: "np_thru_hole", PadType.CONNECT: "connect",
}  # fmt: skip
_ZONE_CONNECT = {"none": 0, "thermal": 1, "solid": 2, "thru_hole_only": 3}
_CORNERS = "top_left top_right bottom_left bottom_right"
#: Height of a part's reference on the fabrication layer, in mm: as large as fits, but readable.
_NAME_SIZE = (0.4, 1.0)

Shapes = dict[str, list[Graphic]]


def write_board(design: PCBDesign, shapes: Shapes | None = None, comment: str = "") -> bytes:
    """``shapes``: the copper of the custom pads, by the pad's id. ``comment`` goes into the title block."""
    codes = {"": 0} | {net.name: i for i, net in enumerate(design.nets, start=1)}
    names = {net.name for net in design.nets}
    ctx = BoardContext(
        text="", version=VERSION, flip=LayerFlip(design.layers), net_codes=codes, net_names=names
    )  # fmt: skip
    own = [g for g in design.outline.graphics if g.id]  # the others are in footprints
    parts = [
        *_head(design, comment),
        *(f"(net {code} {quote(name)})" for name, code in codes.items()),
        *(_footprint(ctx, c, shapes or {}) for c in design.components),
        *(_drawing(ctx, g) for g in (*own, *design.graphics)),
        *(new_text(ctx, _text(t), t.uuid or "") for t in design.texts),
        *(new_track(ctx, _track(t), t.uuid or "") for t in design.tracks),
        *(new_via(ctx, _via(v), v.uuid or "") for v in design.vias),
        *(new_zone(ctx, _zone(z), z.uuid or "") for z in design.zones),
    ]
    return ("(kicad_pcb\n" + "".join(f"\t{part}\n" for part in parts) + ")\n").encode()


def _head(design: PCBDesign, comment: str) -> Iterator[str]:
    thickness = design.constraints.board_thickness
    yield f"(version {VERSION})"
    yield '(generator "via")'
    yield f"(generator_version {quote(design.engine_version)})"
    yield f"(general{f' (thickness {fmt(thickness)})' if thickness else ''} (legacy_teardrops no))"
    yield '(paper "A4")'
    if design.title or comment:
        title = f"(title {quote(design.title)}) " if design.title else ""
        yield f"(title_block {title}{f'(comment 1 {quote(comment)})' if comment else ''})"
    rows = []
    for la in design.layers:
        shown = f" {quote(la.user_name)}" if la.user_name else ""
        rows.append(f"\n\t\t({la.index} {quote(la.name)} {la.source_type or 'user'}{shown})")
    yield f"(layers{''.join(rows)}\n\t)"
    mask = fmt(design.constraints.pad_to_mask_clearance or 0)
    yield f"(setup{_stackup(design.stackup)} (pad_to_mask_clearance {mask}))"


def _stackup(stackup: Stackup | None) -> str:
    if stackup is None:
        return ""
    rows = []
    for la in stackup.layers:
        facts = [f"(type {quote(la.type)})"]
        facts += [f"(thickness {fmt(la.thickness)})"] if la.thickness is not None else []
        facts += [f"(material {quote(la.material)})"] if la.material else []
        facts += [f"(epsilon_r {fmt(la.epsilon_r)})"] if la.epsilon_r is not None else []
        facts += [f"(loss_tangent {fmt(la.loss_tangent)})"] if la.loss_tangent is not None else []
        rows.append(f"\n\t\t\t(layer {quote(la.name)} {' '.join(facts)})")
    finish = f"\n\t\t\t(copper_finish {quote(stackup.copper_finish)})" if stackup.copper_finish else ""
    return f"\n\t\t(stackup{''.join(rows)}{finish}\n\t\t)\n\t\t"


def _track(t: Track) -> dict[str, Any]:
    ends = {k: p.model_dump() for k in ("start", "mid", "end") if (p := getattr(t, k)) is not None}
    return ends | {"width": t.width, "layer": t.layer, "net": t.net or "", "locked": t.locked}


def _via(v: Via) -> dict[str, Any]:
    names = ("diameter", "drill", "layers", "locked")
    return {name: getattr(v, name) for name in names} | {
        "x": v.position.x, "y": v.position.y, "net": v.net or "", "type": v.via_type,
    }  # fmt: skip


def _drawing(ctx: BoardContext, g: Graphic) -> str:
    want = {
        "shape": g.kind, "points": [(p.x, p.y) for p in g.points], "width": g.width, "layer": g.layer,
        "filled": g.filled, "net": g.net, "locked": g.locked,
    }  # fmt: skip
    return new_drawing(ctx, want, g.uuid or "")


def _text(t: Text) -> dict[str, Any]:
    names = ("text", "layer", "rotation", "width", "height", "thickness", "bold", "italic", "align", "valign",
             "mirrored", "font", "locked")  # fmt: skip
    return {name: getattr(t, name) for name in names} | {"x": t.position.x, "y": t.position.y}


def _zone(z: Zone) -> dict[str, Any]:
    want: dict[str, Any] = {
        "outline": [(p.x, p.y) for p in z.outline], "holes": [[(p.x, p.y) for p in ring] for ring in z.holes],
        "net": z.net or "", "copper": [(f.layer, f.corners()) for f in z.fills or []],
    }  # fmt: skip
    names = ("layers", "name", "priority", "clearance", "min_thickness", "pad_connection", "thermal_gap",
             "thermal_bridge", "islands", "island_area", "smoothing", "smoothing_radius", "locked")  # fmt: skip
    want |= {name: v for name in names if (v := getattr(z, name)) is not None}
    if z.keepout:
        rules = z.keepout_rules.model_dump() if z.keepout_rules else {}
        want["keepout"] = {name: allowed is not False for name, allowed in rules.items()}
    if z.hatched:
        line = max(z.min_thickness or 0.0, 0.1)
        want["hatch"] = (line, max(1.27 - line, line))  # a line every 50 mil, as in EAGLE when nobody changes it
    return want


# ------------------------------------------------------------------------- parts


def _footprint(ctx: BoardContext, c: Component, shapes: Shapes) -> str:
    seed = c.uuid or ""

    def ident(what: object) -> str:
        return str(uuid.uuid5(uuid.NAMESPACE_OID, f"{seed}/{what}"))

    def local(x: float, y: float) -> geo.Vec:
        return geo.rotate((x - c.position.x, y - c.position.y), -c.rotation)

    side = "B" if c.side == Side.BOTTOM else "F"
    lines = [f"(footprint {quote(c.footprint)}", *(["(locked yes)"] if c.locked else []), f'(layer "{side}.Cu")',
             f'(uuid "{seed}")', f"(at {fmt(c.position.x)} {fmt(c.position.y)} {fmt(c.rotation)})"]  # fmt: skip
    size = _name_size(c)
    texts = {"Reference": c.reference, "Value": c.value or "", **c.properties}
    for name, value in texts.items():
        height = size if name == "Reference" else 1.0
        effects = f"(effects (font (size {fmt(height)} {fmt(height)}) (thickness {fmt(height * 0.15)}))"
        lines.append(
            f"(property {quote(name)} {quote(value)} (at 0 0 {fmt(_upright(c.rotation))}) (layer \"{side}.Fab\")"
            f"{'' if name == 'Reference' else ' (hide yes)'} (uuid \"{ident(f'property {name}')}\") "
            f"{effects}{' (justify mirror)' if side == 'B' else ''}))"
        )  # fmt: skip
    if c.attributes:
        lines.append(f"(attr {' '.join(c.attributes)})")
    for i, g in enumerate(c.graphics):
        points = [local(p.x, p.y) for p in g.points]
        lines.append(_in_footprint(ctx, g, points, "fp", ident(f"drawing {i}")))
    lines += [_pad(ctx, p, local(p.position.x, p.position.y), shapes) for p in c.pads]
    return "\n\t\t".join(lines) + "\n\t)"


def _upright(rotation: float) -> float:
    """The angle of a text that turns with its part and stays readable."""
    turn = rotation % 180
    return turn - 180 if turn > 90 else turn


def _name_size(c: Component) -> float:
    points = [(p.position.x, p.position.y) for p in c.pads] + [(p.x, p.y) for g in c.graphics for p in g.points]
    if not points:
        return _NAME_SIZE[1]
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    room = max(max(xs) - min(xs), max(ys) - min(ys)) / max(3, len(c.reference))
    return round(min(max(room, _NAME_SIZE[0]), _NAME_SIZE[1]), 2)


def _in_footprint(ctx: BoardContext, g: Graphic, points: list[geo.Vec], prefix: str, ident: str) -> str:
    want = {"shape": g.kind, "points": points, "width": g.width, "layer": g.layer, "filled": g.filled}
    return f"({prefix}_" + new_drawing(ctx, want, ident)[len("(gr_") :].replace("\n", "\n\t")


def _pad(ctx: BoardContext, p: Pad, at: geo.Vec, shapes: Shapes) -> str:
    copper = list(ctx.flip.copper)
    everywhere = set(copper) <= set(p.layers)
    custom = p.shape == "custom"
    shape = {"octagon": "roundrect", "trapezoid": "rect", "chamfered_rect": "rect"}.get(p.shape, p.shape)
    parts = [f"(at {fmt(at[0])} {fmt(at[1])}{f' {fmt(p.rotation)}' if p.rotation else ''})",
             f"(size {fmt(p.size.x)} {fmt(p.size.y)})"]  # fmt: skip
    if p.drill is not None:
        d = p.drill
        size = f"oval {fmt(d.diameter)} {fmt(d.slot_length)}" if d.slot_length else fmt(d.diameter)
        offset = f" (offset {fmt(d.offset.x)} {fmt(d.offset.y)})" if d.offset else ""
        parts.append(f"(drill {size}{offset})")
    parts.append(f"(layers {' '.join(quote(n) for n in _pad_layers(p.layers, copper))})")
    if p.type == PadType.THROUGH_HOLE and not everywhere:
        # KiCad gives a hole a ring on every layer, or with this on the outer ones and where something joins it.
        parts.append("(remove_unused_layers yes) (keep_end_layers yes)")
    if p.shape == "octagon":
        parts.append(f"(roundrect_rratio 0) (chamfer_ratio {OCTAGON}) (chamfer {_CORNERS})")
    elif p.roundrect_ratio is not None:
        parts.append(f"(roundrect_rratio {fmt(p.roundrect_ratio)})")
    if p.net:
        parts.append(f"(net {ctx.net_codes[p.net]} {quote(p.net)})")
    for name in ("solder_mask_margin", "solder_paste_margin", "clearance"):
        if (value := getattr(p, name)) is not None:
            parts.append(f"({name} {fmt(value)})")
    if p.solder_paste_ratio is not None:
        parts.append(f"(solder_paste_margin_ratio {fmt(p.solder_paste_ratio)})")
    if p.zone_connection in _ZONE_CONNECT:
        parts.append(f"(zone_connect {_ZONE_CONNECT[p.zone_connection]})")
    if custom:
        parts.append("(options (clearance outline) (anchor rect))")
        parts.append(f"(primitives{''.join(_primitive(g, p) for g in shapes.get(p.id or '', []))})")
    parts.append(f'(uuid "{p.uuid}")')
    return f"(pad {quote(p.number)} {_PAD_TYPES[p.type]} {shape} {' '.join(parts)})"


def _pad_layers(names: list[str], copper: list[str]) -> list[str]:
    """As KiCad writes them: ``*.Cu`` for all copper, ``*.Mask`` for both sides."""
    out = ["*.Cu"] if set(copper) <= set(names) else [n for n in names if n in copper]
    rest = [n for n in names if n not in copper]
    both = {n[2:] for n in rest if n[:2] == "F." and f"B.{n[2:]}" in rest}
    return out + list(dict.fromkeys(f"*.{n[2:]}" if n[:2] in {"F.", "B."} and n[2:] in both else n for n in rest))


def _primitive(g: Graphic, pad: Pad) -> str:
    """A filled shape of a pad's copper, in the pad's own frame."""

    def local(x: float, y: float) -> str:
        px, py = geo.rotate((x - pad.position.x, y - pad.position.y), -pad.rotation)
        return f"{fmt(px)} {fmt(py)}"

    if g.kind == "circle":
        (a, b) = g.points
        ends = f"(center {local(a.x, a.y)}) (end {local(b.x, b.y)})"
        return f" (gr_circle {ends} (width {fmt(g.width)}) (fill yes))"
    points = g.points
    if g.kind == "rect":
        a, b = points
        points = [a, a.model_copy(update={"x": b.x}), b, a.model_copy(update={"y": b.y})]
    corners = [f"(xy {local(p.x, p.y)})" for p in points]
    rows = "".join("\n\t\t\t\t" + " ".join(corners[i : i + 8]) for i in range(0, len(corners), 8))
    return f" (gr_poly (pts{rows}) (width {fmt(g.width)}) (fill yes))"


# ------------------------------------------------------------------------- project and rules


def write_project(design: PCBDesign, name: str) -> bytes | None:
    """The ``.kicad_pro`` with the board's own rules, or None when it has none: then nothing should look as if."""
    constraints = design.constraints
    if constraints.rules is None and not constraints.net_classes:
        return None
    rules = (constraints.rules or DesignRules()).model_dump()
    # A rule that the board doesn't have mustn't come from KiCad's defaults.
    limits = {
        key: value if value is not None else False if key.startswith("allow_") else 0.0 for key, value in rules.items()
    }
    classes = [
        {"name": c.name} | {
            key: value for key in ("clearance", "track_width", "via_diameter", "via_drill")
            if (value := getattr(c, key)) is not None
        }
        for c in constraints.net_classes
    ]  # fmt: skip
    of_net = {net: c.name for c in constraints.net_classes if c.name != "Default" for net in c.nets}
    project = {
        "board": {"design_settings": {"meta": {"version": 2}, "rules": limits}},
        "meta": {"filename": f"{name}.kicad_pro", "version": 1},
        "net_settings": {
            "classes": classes, "meta": {"version": 3}, "netclass_assignments": of_net or None, "netclass_patterns": [],
        },
    }  # fmt: skip
    return (json.dumps(project, indent=2) + "\n").encode()


def write_rules(design: PCBDesign) -> bytes | None:
    """The ``.kicad_dru`` with the board's custom rules."""
    rules = []
    for r in design.constraints.custom_rules:
        condition = f"\n\t(condition {quote(r.condition)})" if r.condition else ""
        rules.append(f"(rule {quote(r.name)}{condition}{''.join(f'\n\t{c.raw}' for c in r.constraints)})\n")
    return ("(version 1)\n" + "\n".join(rules)).encode() if rules else None


def file_name(name: str) -> str:
    """A name for the board's files that every system takes."""
    return re.sub(r"[^\w.\- ]", "_", name).strip(" .")[:100] or "board"
