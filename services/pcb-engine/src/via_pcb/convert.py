"""A board from another tool as a new KiCad board: the same board in KiCad's terms, and what that costs.

``to_kicad`` changes the model until KiCad can hold it: its layers, one shape per pad, zones with settings, rules.
Nothing moves. What can't come along, or comes along differently, is named in ``notes``: the original stays as it is,
but whoever goes on with the KiCad board has to know. ``via_pcb.kicad_write`` writes the result.
"""

from __future__ import annotations

import io
import math
import re
import uuid
import zipfile
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from itertools import pairwise
from typing import NamedTuple

from via_pcb import geometry as geo
from via_pcb.adapters.base import UnsupportedFormatError
from via_pcb.adapters.ipc2581_shapes import Form, anchor, loops_of
from via_pcb.adapters.kicad import layer_kind
from via_pcb.kicad_write import Shapes, file_name, write_board, write_project, write_rules
from via_pcb.models import (
    Component,
    CustomRule,
    DesignRules,
    Graphic,
    KeepoutRules,
    Layer,
    LayerKind,
    NetClass,
    Pad,
    PadType,
    ParseWarning,
    PCBDesign,
    Point,
    RuleConstraint,
    Side,
    Stackup,
    StackupLayer,
    Text,
    Track,
    Via,
    Zone,
)

#: The layers that every KiCad board has besides copper: number, name, and what KiCad 8 shows for it.
_TECHNICAL = [
    (32, "B.Adhes", "B.Adhesive"), (33, "F.Adhes", "F.Adhesive"), (34, "B.Paste", None), (35, "F.Paste", None),
    (36, "B.SilkS", "B.Silkscreen"), (37, "F.SilkS", "F.Silkscreen"), (38, "B.Mask", None), (39, "F.Mask", None),
    (40, "Dwgs.User", "User.Drawings"), (41, "Cmts.User", "User.Comments"), (42, "Eco1.User", "User.Eco1"),
    (43, "Eco2.User", "User.Eco2"), (44, "Edge.Cuts", None), (45, "Margin", None), (46, "B.CrtYd", "B.Courtyard"),
    (47, "F.CrtYd", "F.Courtyard"), (48, "B.Fab", None), (49, "F.Fab", None),
]  # fmt: skip
_BACK, _FIRST_USER, _USER_LAYERS = 31, 50, 9
_MOST_COPPER = 32
#: Where drawings go whose layer finds no place of its own.
_REST = "Cmts.User"
#: What a pad can be on besides copper.
_ON_PADS = {f"{side}.{what}" for side in "FB" for what in ("Mask", "Paste", "Adhes", "SilkS")}
_ATTRIBUTES = {
    "smd", "through_hole", "board_only", "exclude_from_pos_files", "exclude_from_bom", "allow_missing_courtyard",
    "allow_soldermask_bridges", "dnp",
}  # fmt: skip

#: Settings for copper whose file has none, in mm. KiCad needs all of them.
_CLEARANCE, _GAP, _BRIDGE, _THINNEST = 0.0, 0.5, 0.5, 0.25
#: The narrowest copper of a zone that was poured already. Less would only cost time, more would lose thin places.
_POURED_THINNEST = 0.1
#: An opening in poured copper that is smaller than this, in mm², closes when the zone is filled again.
_SMALL_OPENING = 1.0
#: How far from the edge of a pad the gaps of its thermal relief reach at most.
_RELIEF = 1.0
#: A line of the outline that has no width: KiCad shows none without.
_EDGE_WIDTH = 0.05

#: Warnings of the reading that name something the original has and the KiCad board won't.
_UNREAD = {
    "invalid_object", "unsupported_object", "unsupported_curve", "panel", "other_steps", "other_stackups",
    "clearance_matrix", "class_clearances", "outer_copper_only", "via_shape", "hole_shape", "slot_depth", "slot_size",
    "missing_drill", "pads_misplaced", "missing_package", "unknown_pad", "invalid_layer", "missing_rules", "via_land",
}  # fmt: skip


@dataclass
class Converted:
    design: PCBDesign
    #: The copper of the custom pads, by the pad's id.
    shapes: Shapes = field(default_factory=dict)
    notes: list[ParseWarning] = field(default_factory=list)


def to_kicad(design: PCBDesign) -> Converted:
    """``design`` in KiCad's terms. It is changed in place, so that a large board isn't there twice."""
    return _Conversion(design).run()


def kicad_files(done: Converted, name: str) -> tuple[bytes, str]:
    """The board as a file, and what to call it: a project archive when the board has rules, or else the board alone."""
    design, name = done.design, file_name(name)
    origin = " ".join(filter(None, [design.source.generator or design.source.format, design.source.format_version]))
    board = write_board(design, done.shapes, f"Converted by VIA from {design.source.filename or origin}")
    project, rules = write_project(design, name), write_rules(design)
    if project is None:
        return board, f"{name}.kicad_pcb"
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for ending, content in (("kicad_pcb", board), ("kicad_pro", project), ("kicad_dru", rules)):
            if content is not None:  # always the same date, so that the same board gives the same file
                archive.writestr(zipfile.ZipInfo(f"{name}/{name}.{ending}"), content, zipfile.ZIP_DEFLATED)
    return out.getvalue(), f"{name}.zip"


def _some(n: int, what: str) -> str:
    return f"{n} {what}{'' if n == 1 else 's'}"


class _Thing(NamedTuple):
    """Something on a copper layer that poured copper keeps away from, or joins."""

    x: float
    y: float
    net: str | None
    #: How far a pad or via reaches from its middle. None: a track, a hole or the like, which has no thermal relief.
    reach: float | None


class _Conversion:
    def __init__(self, design: PCBDesign) -> None:
        self.design = design
        self.notes: list[ParseWarning] = []
        self.shapes: Shapes = {}
        self.eagle = design.source.format == "eagle"

    def note(self, code: str, message: str) -> None:
        self.notes.append(ParseWarning(code=code, message=message))

    def run(self) -> Converted:
        self._layers()
        self._identities()
        self._pads()
        self._drawings()
        self._copper()
        self._zones()
        self._stackup()
        self._rules()
        self._unread()
        return Converted(self.design, self.shapes, self.notes)

    # ------------------------------------------------------------------ layers
    def _layers(self) -> None:
        d = self.design
        copper = [la for la in d.layers if la.kind == LayerKind.COPPER]
        if len(copper) > _MOST_COPPER:
            raise UnsupportedFormatError(f"The board has {len(copper)} copper layers. KiCad boards can have 32.")
        self.was = [la.name for la in copper]
        inner = [la for la in copper if la.side == Side.INNER]
        ends = {la.name: la for la in copper if la.side != Side.INNER}
        if len(inner) % 2:
            inner.append(Layer(index=0, name=f"In{len(inner) + 1}.Cu", kind=LayerKind.COPPER, side=Side.INNER))
        rows = [("F.Cu", Side.TOP, 0), *((la.name, Side.INNER, i) for i, la in enumerate(inner, start=1)),
                ("B.Cu", Side.BOTTOM, _BACK)]  # fmt: skip
        known = ends | {la.name: la for la in inner}
        layers = []
        for name, side, index in rows:
            old = known.get(name)
            source = (old.source_type or "").lower() if old else ""
            kind = "power" if source in {"plane", "power"} else source if source in {"mixed", "jumper"} else "signal"
            shown = old.user_name if old and old.user_name != name else None
            layers.append(
                Layer(index=index, name=name, kind=LayerKind.COPPER, side=side, source_type=kind, user_name=shown)
            )
        new = [la.name for la in layers if la.name not in self.was]
        if new:
            self.note("empty_layer", "KiCad boards have an even number of copper layers, so there is an empty one: "
                                     f"{' and '.join(new)}.")  # fmt: skip
        self.copper = [la.name for la in layers]

        self.place: dict[str, str] = {name: name for name in self.copper}
        shown_as = {shown: name for _, name, shown in _TECHNICAL if shown}
        for index, name, shown in _TECHNICAL:
            kind_, side = layer_kind(name)
            layers.append(Layer(index=index, name=name, kind=kind_, side=side, source_type="user", user_name=shown))
            self.place[name] = name
        others = [la for la in d.layers if la.kind != LayerKind.COPPER and la.name not in self.place]
        free = iter(range(_USER_LAYERS))
        merged: list[str] = []
        for la in others:
            if la.name in shown_as:  # KiCad's own, in a file that KiCad exported
                self.place[la.name] = shown_as[la.name]
                continue
            number = next(free, None)
            if number is None:
                self.place[la.name] = _REST
                merged.append(la.user_name or la.name)
                continue
            name = self.place[la.name] = f"User.{number + 1}"
            layers.append(Layer(index=_FIRST_USER + number, name=name, kind=LayerKind.USER, side=Side.NONE,
                                source_type="user", user_name=la.user_name or la.name))  # fmt: skip
        if merged:
            self.note("merged_layers", f"KiCad 8 has nine layers for drawings of your own. What was on "
                                       f"{', '.join(merged)} is on {_REST}.")  # fmt: skip
        d.layers = layers

    def on(self, layer: str) -> str:
        return self.place.get(layer, _REST)

    # -------------------------------------------------------------- identities
    def _identities(self) -> None:
        """Every object gets a UUID that follows from the file and the object, so the same board converts the same."""
        d = self.design
        space = uuid.uuid5(uuid.NAMESPACE_OID, d.source.sha256)
        own = [g for g in d.outline.graphics if g.id]
        objects: list[Component | Pad | Track | Via | Zone | Graphic | Text] = [
            *d.components, *(p for c in d.components for p in c.pads), *d.tracks, *d.vias, *d.zones, *own,
            *d.graphics, *d.texts,
        ]  # fmt: skip
        for o in objects:
            o.uuid = o.id = str(uuid.uuid5(space, o.id or ""))

    # -------------------------------------------------------------------- pads
    def _pads(self) -> None:
        """A pad has one shape in KiCad 8. In the model the rest of its copper is drawn on its layers: here that
        becomes part of the pad, or a pad of its own with the same number, and moves with the part."""
        d = self.design
        #: Filled shapes on copper, by layer and net.
        drawn: dict[tuple[str, str | None], list[tuple[int, Graphic]]] = defaultdict(list)
        for i, g in enumerate(d.graphics):
            if g.filled and g.layer in self.copper:
                drawn[g.layer, g.net].append((i, g))
        used: set[int] = set()
        lost: Counter[str] = Counter()
        through = [set(p.layers) for c in d.components for p in c.pads if p.type == PadType.THROUGH_HOLE]
        #: Copper on which no pad was read: planes drawn as a negative. A ring that is missing there says nothing.
        self.bare = set(self.was) - set().union(*through) if through else set()
        missing = several = 0
        for c in d.components:
            pads = []
            for p in c.pads:
                self._layers_of(p)
                found: dict[str, Graphic] = {}
                for layer in (n for n in p.layers if n in self.copper and p.type != PadType.NPTH):
                    here = [
                        (i, g) for i, g in drawn.get((layer, p.net), ()) if i not in used and _covers(g, p.position)
                    ]
                    if here:
                        i, found[layer] = min(here, key=lambda pair: _box_area(pair[1]))
                        used.add(i)
                made = self._shaped(p, found, lost)
                several += len(made) > 1
                pads += made
                missing += p.type == PadType.THROUGH_HOLE and p.drill is None
            c.pads = pads
        d.graphics = [g for i, g in enumerate(d.graphics) if i not in used]
        if several:
            self.note("several_pads", f"{_some(several, 'pad')} with another shape on some layers: now several pads "
                                      "with the same number, because a pad has one shape in KiCad 8.")  # fmt: skip
        if lost["corners"]:
            self.note("pad_corners", f"{_some(lost['corners'], 'pad')} with cut corners: now without the cut.")
        if lost["opening"]:
            self.note("pad_openings", f"{_some(lost['opening'], 'opening')} for solder mask or paste of a shape that "
                                      "VIA doesn't keep: now a rectangle.")  # fmt: skip
        if lost["mask"]:
            self.note("mask_openings", f"The opening in the solder mask of {_some(lost['mask'], 'pad')} had another "
                                       "shape than the pad. Now it is as large as the pad.")  # fmt: skip
        if missing:
            self.note("missing_holes", f"{_some(missing, 'pad')} through the board without a hole in the file: set its "
                                       "size in KiCad.")  # fmt: skip

    def _layers_of(self, p: Pad) -> None:
        names = [self.on(n) for n in p.layers]
        there = set(p.layers) | (self.bare if p.type in {PadType.THROUGH_HOLE, PadType.NPTH} else set())
        if set(self.was) <= there:  # it goes through the whole board, also through a layer that is new
            names = [*self.copper, *(n for n in names if n not in self.copper)]
        p.layers = list(dict.fromkeys(n for n in names if n in self.copper or n in _ON_PADS))

    def _shaped(self, p: Pad, found: dict[str, Graphic], lost: Counter[str]) -> list[Pad]:
        copper = [n for n in p.layers if n in self.copper]
        if self.design.source.format == "ipc2581" and copper and p.solder_mask_margin is None:
            lost["mask"] += any(n.endswith(".Mask") for n in p.layers) and p.type != PadType.NPTH
        if p.shape in {"chamfered_rect", "trapezoid"}:
            p.shape = "rect"
            lost["corners"] += 1
        if p.shape != "custom":
            return [p, *self._more(p, found)]
        shapes = list(found.values())
        if len(found) == len(copper) and shapes and all(_same(g, shapes[0]) for g in shapes):
            self.shapes[p.id or ""] = shapes[:1]
            return [p]
        p.shape = "rect"  # what all layers have; the rest is on its own layer
        lost["opening"] += not copper
        return [p, *self._more(p, found)]

    def _more(self, p: Pad, found: dict[str, Graphic]) -> Iterator[Pad]:
        for layer, g in found.items():
            ident = str(uuid.uuid5(uuid.NAMESPACE_OID, f"{p.id}/{layer}"))
            more = Pad(number=p.number, type=PadType.SMD, shape="circle", position=p.position, size=p.size,
                       layers=[layer], net=p.net, id=ident, uuid=ident, zone_connection=p.zone_connection)  # fmt: skip
            if g.kind == "circle":
                d = round(2 * geo.distance(*((q.x, q.y) for q in g.points)) + g.width, 6)
                more.position, more.size = g.points[0], Point(x=d, y=d)
            elif g.kind == "rect" and not g.width:
                a, b = g.points
                more.shape = "rect"
                more.position = Point(x=round((a.x + b.x) / 2, 6), y=round((a.y + b.y) / 2, 6))
                more.size = Point(x=round(abs(b.x - a.x), 6), y=round(abs(b.y - a.y), 6))
            else:
                corners = [(q.x - p.position.x, q.y - p.position.y) for q in _corners(g)]
                middle, size = anchor(Form("area", paths=[[*corners, corners[0]]]))
                more.shape = "custom"
                more.position = Point(x=round(p.position.x + middle[0], 6), y=round(p.position.y + middle[1], 6))
                more.size = Point(x=round(size[0], 6), y=round(size[1], 6))
                self.shapes[ident] = [g]
            yield more

    # ---------------------------------------------------------------- drawings
    def _drawings(self) -> None:
        d = self.design
        edges = [g for g in d.outline.graphics if g.id]
        for g in (*edges, *d.graphics):
            self._drawing(g)
        for c in d.components:
            c.attributes = [a for a in c.attributes if a in _ATTRIBUTES]
            c.footprint = _footprint_name(c.footprint)
            own = {"Reference", "Value"}  # what a part calls so itself; an attribute can have the same name
            c.properties = {f"{k} (attribute)" if k in own else k: v for k, v in c.properties.items() if k and v}
            for g in c.graphics:
                self._drawing(g)
                if g.kind == "rect" and c.rotation:  # it isn't a rectangle along the axes of the part
                    g.kind, g.points = "polygon", _corners(g)
        d.outline.graphics = [*edges, *(g for c in d.components for g in c.graphics if g.layer == "Edge.Cuts")]
        fonts = 0
        for t in d.texts:
            t.layer = self.on(t.layer)
            fonts += t.font is not None
            t.font = None
        if fonts:
            self.note(
                "fonts",
                f"{_some(fonts, 'text')} in a typeface that KiCad doesn't have: now in its own, as large as before.",
            )

    def _drawing(self, g: Graphic) -> None:
        g.layer, g.arcs = self.on(g.layer), False
        if g.layer == "Edge.Cuts":
            g.filled, g.width = False, g.width or _EDGE_WIDTH

    # ------------------------------------------------------------------ copper
    def _copper(self) -> None:
        for t in self.design.tracks:
            if t.mid and geo.circle_through((t.start.x, t.start.y), (t.mid.x, t.mid.y), (t.end.x, t.end.y)) is None:
                t.kind, t.mid = "segment", None  # so flat that it is a line

    # ------------------------------------------------------------------- zones
    def _zones(self) -> None:
        d = self.design
        poured = [z for z in d.zones if z.fills and not z.keepout]
        self._drop_split_planes()
        things = self._things() if poured else {}
        for z in d.zones:
            z.arcs = False
            z.layers = list(self.copper) if set(self.was) <= set(z.layers) else [self.on(n) for n in z.layers]
            z.clearance = z.clearance if z.clearance is not None else _CLEARANCE
            if z.keepout:
                z.min_thickness = _THINNEST
                self._keep_out(z)
                continue
            if z.fills and any(f.stroke for f in z.fills):
                z.fills = []
            if z.fills:
                self._poured(z, things.get(z.layers[0], []))
            z.min_thickness = max(z.min_thickness or _THINNEST, 0.025)
            z.pad_connection = z.pad_connection or "thermal"
            z.thermal_gap = z.thermal_gap or _GAP
            # EAGLE's spokes are at least as wide as the pen of the polygon.
            z.thermal_bridge = z.thermal_bridge or (z.min_thickness if self.eagle else _BRIDGE)
            z.islands, z.smoothing = z.islands or "always", z.smoothing or "none"
            z.fills = z.fills or []
            z.filled = bool(z.fills)
        for z in poured:
            z.priority = sum(1 for o in poured if _lies_in(z, o)) or None
        hatched = sum(1 for z in d.zones if z.hatched)
        if hatched:
            self.note("hatched", f"{_some(hatched, 'area')} of hatched copper: KiCad draws the grid its own way.")
        if poured:
            self.note("poured_copper", f"{_some(len(poured), 'zone')} with the copper as it was poured. When you fill "
                                       "zones again, KiCad pours them anew, with your clearances and its own thermal "
                                       "reliefs.")  # fmt: skip
        empty = sum(1 for z in d.zones if not z.keepout and not z.fills)
        if empty and not self.eagle:
            self.note("empty_zones", f"{_some(empty, 'zone')} without copper, because VIA can't tell from the file "
                                     "where it is. Fill the zones when your rules are set.")  # fmt: skip

    def _keep_out(self, z: Zone) -> None:
        """An area in an EAGLE part keeps other copper away, not the part's own pads. KiCad knows no such difference."""
        rules = z.keepout_rules = z.keepout_rules or KeepoutRules()
        if rules.pads is not False or not self.eagle:
            return
        ring = [(p.x, p.y) for p in z.outline]
        part = next(
            (c for c in self.design.components if c.reference and (z.name or "").startswith(f"{c.reference} ")), None
        )
        if part and any(geo.inside((p.position.x, p.position.y), ring) for p in part.pads):
            rules.pads = True

    def _drop_split_planes(self) -> None:
        """A plane drawn as a negative is a zone all over the board, if it has one net. With several nets the file
        says where it is split, but VIA doesn't read that, and zones on top of each other would be wrong."""
        d = self.design
        planes: dict[tuple[str, str], list[Zone]] = defaultdict(list)
        for z in d.zones:
            if not z.keepout and z.fills is None and not z.hatched:
                planes[z.layers[0], str(z.outline)].append(z)
        for (layer, _), zones in planes.items():
            nets = sorted({z.net or "" for z in zones})
            if len(nets) < 2:
                continue
            gone = {id(z) for z in zones}
            d.zones = [z for z in d.zones if id(z) not in gone]
            shown = next((la.user_name for la in d.layers if la.name == layer and la.user_name), layer)
            self.note("split_plane", f"The plane {shown} is split between {', '.join(nets[:8])}"
                                     f"{' and others' if len(nets) > 8 else ''}, and VIA can't tell where. It has no "
                                     "copper in the KiCad board: draw a zone for each.")  # fmt: skip

    def _things(self) -> dict[str, list[_Thing]]:
        d = self.design
        out: dict[str, list[_Thing]] = defaultdict(list)
        for c in d.components:
            for p in c.pads:
                reach = None if p.type == PadType.NPTH else math.hypot(p.size.x, p.size.y) / 2
                thing = _Thing(p.position.x, p.position.y, None if p.type == PadType.NPTH else p.net, reach)
                for layer in p.layers if p.drill is None else self.copper:
                    out[layer].append(thing)
        for v in d.vias:
            first, last = (self.copper.index(n) for n in (v.layers[0], v.layers[-1]))
            for layer in self.copper[first : last + 1]:
                out[layer].append(_Thing(v.position.x, v.position.y, v.net, v.diameter / 2))
        for t in d.tracks:
            middle = t.mid or Point(x=(t.start.x + t.end.x) / 2, y=(t.start.y + t.end.y) / 2)
            out[t.layer] += [_Thing(p.x, p.y, t.net, None) for p in (t.start, middle, t.end)]
        for z in d.zones:
            if not z.keepout:
                out[z.layers[0]].append(_Thing(z.outline[0].x, z.outline[0].y, z.net, None))
        for g in d.graphics:
            if g.layer in self.copper:
                out[g.layer] += [_Thing(p.x, p.y, g.net, None) for p in g.points]
        return out

    def _poured(self, z: Zone, things: list[_Thing]) -> None:
        """Settings with which KiCad pours about the same copper again. Most openings are clearances and thermal
        reliefs, which KiCad makes anew. One with nothing in it was drawn on purpose, and stays."""
        assert z.fills
        z.min_thickness, z.islands = _POURED_THINNEST, "never"
        ring = z.fills[0].corners()
        openings = [(ring_, _Box.of(ring_)) for ring_ in loops_of(ring)[1:]]
        relief = False
        kept: list[list[Point]] = []
        grid = _Grid(things)
        for opening, box in openings:
            near = grid.near(box, _RELIEF)
            if any(box.holds(t.x, t.y) and geo.inside((t.x, t.y), opening) for t in near):
                continue
            own = [t for t in near if t.reach is not None and t.net == z.net]
            if any(all(math.hypot(x - t.x, y - t.y) <= (t.reach or 0) + _RELIEF for x, y in opening) for t in own):
                relief = True
            elif geo.polygon_area(opening) >= _SMALL_OPENING:
                kept.append([_point(p) for p in opening])
        z.holes = kept
        z.pad_connection = "thermal" if relief else "solid"

    # ------------------------------------------------------------------ stackup
    def _stackup(self) -> None:
        d = self.design
        if d.stackup is None:
            return
        d.stackup, problem = _stackup_of(d.stackup, self.copper)
        if problem:
            self.note("stackup", f"The stackup isn't in the KiCad board: {problem}.")

    # ------------------------------------------------------------------- rules
    def _rules(self) -> None:
        c = self.design.constraints
        if c.rules is None and not c.net_classes:
            self.note("no_rules", "The file has no design rules. Until you set yours, KiCad uses its own defaults, "
                                  "such as a clearance of 0.2 mm.")  # fmt: skip
            return
        rules = c.rules = c.rules or DesignRules()
        if any(v.via_type == "blind" for v in self.design.vias):
            rules.allow_blind_buried_vias = True
        first = next((nc for nc in c.net_classes if nc.name.lower() == "default"), None)
        if first is None:
            first = NetClass(name="Default")
            named = {n for nc in c.net_classes for n in nc.nets}
            first.nets = [n.name for n in self.design.nets if n.name not in named]
        c.net_classes = [first, *(nc for nc in c.net_classes if nc is not first)]
        for nc in c.net_classes:
            self._net_class(nc, rules, c.custom_rules)
        first.name = "Default"
        if c.custom_rules:
            self.note("least_widths", "EAGLE's net classes say the least width and drill, KiCad's the width of new "
                                      "tracks. The least ones are custom rules now.")  # fmt: skip
        c.rules_source = "project_file"

    @staticmethod
    def _net_class(nc: NetClass, rules: DesignRules, custom: list[CustomRule]) -> None:
        shown = "Default" if nc.name.lower() == "default" else nc.name
        of_class = f"A.NetClass == '{shown}'"
        for what, kind, least, condition in (
            ("track width", "track_width", nc.track_width, of_class),
            ("via drill", "hole_size", nc.via_drill, f"A.Type == 'Via' && {of_class}"),
        ):
            if least and "'" not in shown:
                limit = RuleConstraint(kind=kind, min=least, raw=f"(constraint {kind} (min {least:g}mm))")
                custom.append(CustomRule(name=f"{shown}: {what}", condition=condition, constraints=[limit]))
        nc.clearance = nc.clearance or rules.min_clearance
        nc.track_width = nc.track_width or rules.min_track_width
        nc.via_drill = nc.via_drill or rules.min_through_hole_diameter
        if nc.via_drill and rules.min_via_annular_width:
            nc.via_diameter = round(nc.via_drill + 2 * rules.min_via_annular_width, 6)

    # --------------------------------------------------------- what stays behind
    def _unread(self) -> None:
        d = self.design
        if d.components:
            printed = "Names and values printed next to the parts aren't carried over: VIA doesn't read them."
            drawn = "Names printed next to the parts are drawings, as in the file."
            fab = "Every part has its name on the fabrication layer (F.Fab, B.Fab)."
            self.note("part_names", f"{printed if self.eagle else drawn} {fab}")
        if self.eagle and any(not z.keepout for z in d.zones):
            self.note("polygon_edges", "EAGLE draws the edge of a polygon with a pen, so its copper goes half the "
                                       "pen's width further. In KiCad it ends at the edge.")  # fmt: skip
        for w in d.warnings:
            if w.code == "not_shown":
                named = re.split(r" stays? in the file", w.message)[0]
                self.note(w.code, f"Not in the KiCad board, because VIA doesn't read it: {named}.")
            elif w.code in _UNREAD:
                self.note(w.code, w.message if w.message.endswith(".") else f"{w.message}.")
        d.warnings = []


# --------------------------------------------------------------------------- shapes


def _point(p: geo.Vec) -> Point:
    return Point(x=round(p[0], 6), y=round(p[1], 6))


def _corners(g: Graphic) -> list[Point]:
    if g.kind != "rect":
        return g.points
    a, b = g.points
    return [a, Point(x=b.x, y=a.y), b, Point(x=a.x, y=b.y)]


def _covers(g: Graphic, p: Point) -> bool:
    if g.kind == "circle":
        a, b = g.points
        return math.hypot(p.x - a.x, p.y - a.y) <= math.hypot(b.x - a.x, b.y - a.y)
    return g.kind in {"rect", "polygon"} and geo.inside((p.x, p.y), [(q.x, q.y) for q in _corners(g)])


def _box_area(g: Graphic) -> float:
    if g.kind == "circle":
        a, b = g.points
        return 4 * ((b.x - a.x) ** 2 + (b.y - a.y) ** 2)
    return _Box.of([(p.x, p.y) for p in g.points]).area


def _same(a: Graphic, b: Graphic) -> bool:
    return (a.kind, a.width, a.points) == (b.kind, b.width, b.points)


def _footprint_name(name: str) -> str:
    """Without the characters that KiCad replaces itself: a name is ``library:footprint``."""
    library, colon, own = name.partition(":")
    clean = [re.sub(r'[:\\<>"\t\r\n]', "_", part) for part in ((library, own) if colon else (name,))]
    return ":".join(clean)


class _Box(NamedTuple):
    x1: float
    y1: float
    x2: float
    y2: float

    @classmethod
    def of(cls, points: Iterable[geo.Vec]) -> _Box:
        xs, ys = zip(*points, strict=True)
        return cls(min(xs), min(ys), max(xs), max(ys))

    @property
    def area(self) -> float:
        return (self.x2 - self.x1) * (self.y2 - self.y1)

    def holds(self, x: float, y: float) -> bool:
        return self.x1 <= x <= self.x2 and self.y1 <= y <= self.y2


class _Grid:
    """What is near a box, without looking at everything on the layer."""

    CELL = 2.0

    def __init__(self, things: list[_Thing]) -> None:
        self._cells: dict[tuple[int, int], list[_Thing]] = defaultdict(list)
        self._far = max((t.reach or 0.0 for t in things), default=0.0)
        for t in things:
            self._cells[math.floor(t.x / self.CELL), math.floor(t.y / self.CELL)].append(t)

    def near(self, box: _Box, margin: float) -> list[_Thing]:
        m = margin + self._far
        x1, y1, x2, y2 = (math.floor(v / self.CELL) for v in (box.x1 - m, box.y1 - m, box.x2 + m, box.y2 + m))
        if (x2 - x1 + 1) * (y2 - y1 + 1) > len(self._cells):
            return [t for cell in self._cells.values() for t in cell]
        return [t for x in range(x1, x2 + 1) for y in range(y1, y2 + 1) for t in self._cells.get((x, y), ())]


def _lies_in(z: Zone, other: Zone) -> bool:
    """Whether a zone lies in the outline of a larger one on its layer, also in part: it comes first then."""
    if z is other or z.layers != other.layers or z.area >= other.area:
        return False
    ring = [(q.x, q.y) for q in other.outline]
    box = _Box.of(ring)
    return any(box.holds(p.x, p.y) and geo.inside((p.x, p.y), ring) for p in z.outline)


# --------------------------------------------------------------------------- stackup


def _stackup_of(stackup: Stackup, copper: list[str]) -> tuple[Stackup | None, str]:
    """The stackup as KiCad has it: copper with one dielectric between each two, and the outer layers by name."""
    at = [i for i, la in enumerate(stackup.layers) if la.name in copper]
    if [stackup.layers[i].name for i in at] != copper:
        return None, "it doesn't list the same copper layers as the board"
    if any(stackup.layers[i].thickness is None for i in at):
        return None, "it doesn't say how thick the copper is"
    outside = {la.name: la for la in stackup.layers}

    def outer(side: str, kinds: Iterable[tuple[str, str]]) -> list[StackupLayer]:
        word = "Top" if side == "F" else "Bottom"
        found = [(f"{side}.{name}", f"{word} {kind}") for name, kind in kinds]
        return [
            StackupLayer(name=name, type=kind, thickness=outside[name].thickness if "Mask" in kind else None)
            for name, kind in found if name in outside
        ]  # fmt: skip

    kinds = [("SilkS", "Silk Screen"), ("Paste", "Solder Paste"), ("Mask", "Solder Mask")]
    out = outer("F", kinds)
    for number, (i, j) in enumerate(pairwise(at), start=1):
        sheets = stackup.layers[i + 1 : j]
        if not sheets or any(la.thickness is None for la in sheets):
            return None, "it doesn't say how thick everything between the copper is"
        out.append(StackupLayer(name=stackup.layers[i].name, type="copper", thickness=stackup.layers[i].thickness))
        facts: dict[str, set[object]] = {
            k: {getattr(la, k) for la in sheets} for k in ("material", "epsilon_r", "loss_tangent")
        }
        one = {k: next(iter(v)) if len(v) == 1 else None for k, v in facts.items()}
        kind = sheets[0].type if sheets[0].type in {"core", "prepreg"} else "core" if len(copper) == 2 else "prepreg"
        total = round(sum(la.thickness or 0.0 for la in sheets), 6)
        out.append(
            StackupLayer.model_validate({"name": f"dielectric {number}", "type": kind, "thickness": total, **one})
        )
    last = stackup.layers[at[-1]]
    out.append(StackupLayer(name=last.name, type="copper", thickness=last.thickness))
    out += reversed(outer("B", kinds))
    return Stackup(layers=out, copper_finish=stackup.copper_finish), ""
