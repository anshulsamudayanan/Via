"""IPC-2581 adapter.

IPC-2581 (DPMX) is the open XML format that design tools export for manufacturing and assembly: Allegro, Altium,
KiCad, Zuken, Mentor and others write it. Revisions A, B and C are read.

What is extracted (and only this, see docs/ENGINEERING.md): layers and the stackup with its materials, nets, parts
with their pads, value and the characteristics in the parts list, tracks, vias, holes and slots, copper areas with
their cut-outs, drawings, and the board's outline.

Not extracted: design rules (the format has none), the zones that copper was poured from, texts as text (they are
drawings here), packages beyond their pins, approved vendors, test points, impedance and other specifications,
design-for-manufacturing results and contact data. One board is read; panels and other steps are named in a warning.

The files are flat: they say what is on each layer, not which object it belongs to. So a pad is what lies on several
layers at one place for the same pin, with the hole there; a via is a plated hole without a pin.

IPC-2581's Y axis points up. The model's always points down, so every point is read as (x, -y). Angles keep their
sign: counter-clockwise, seen from above the board, in both.
"""

from __future__ import annotations

import hashlib
import math
import re
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field

from via_pcb import geometry as geo
from via_pcb.adapters.base import PCBAdapter, UnsupportedFormatError
from via_pcb.adapters.common import (
    InvalidObjectError,
    WarningLog,
    add_loose_holes,
    angle,
    as_number,
    assign_ids,
    content_bbox,
    number,
    outline_of,
    point,
)
from via_pcb.adapters.ipc2581_shapes import (
    HERE,
    ROUNDED,
    SAME,
    Form,
    Place,
    anchor,
    arc_steps,
    drawing,
    fold_path,
    merged,
    obround,
    outer_edge,
    path_of,
    plain,
    regular,
    rounded,
    slit,
    strokes,
    yes,
)
from via_pcb.models import (
    BoardOutline,
    Component,
    DesignConstraints,
    Drill,
    Graphic,
    Layer,
    LayerKind,
    Net,
    Pad,
    PadType,
    PCBDesign,
    Side,
    SourceInfo,
    Stackup,
    StackupLayer,
    Track,
    Via,
    Zone,
    ZoneFill,
)
from via_pcb.outline import board_outline
from via_pcb.parser import XMLNode, XMLParseError, parse_xml
from via_pcb.stats import design_stats

_ROOT = re.compile(rb"<(?:[A-Za-z_][\w.-]*:)?IPC-2581[\s>]")
_MM = {"MILLIMETER": 1.0, "MICRON": 0.001, "INCH": 25.4}
_REVISIONS = {"A", "B", "B1", "C"}

_COPPER = {"CONDUCTOR", "CONDFOIL", "CONDFILM", "PLANE", "SIGNAL", "MIXED"}
_DRILLED = {"DRILL", "ROUT", "ROUTE"}
#: ``layerFunction`` -> the model's name of such a layer, after "F." or "B.", its kind, and its name in a stackup.
_SIDED: dict[str, tuple[str, LayerKind, str]] = {
    "SILKSCREEN": ("SilkS", LayerKind.SILKSCREEN, "Silk Screen"),
    "LEGEND": ("SilkS", LayerKind.SILKSCREEN, "Silk Screen"),
    "SOLDERMASK": ("Mask", LayerKind.SOLDER_MASK, "Solder Mask"),
    "SOLDERPASTE": ("Paste", LayerKind.SOLDER_PASTE, "Solder Paste"),
    "PASTEMASK": ("Paste", LayerKind.SOLDER_PASTE, "Solder Paste"),
    "GLUE": ("Adhes", LayerKind.ADHESIVE, "Adhesive"),
    "ASSEMBLY": ("Fab", LayerKind.FABRICATION, "Assembly"),
    "COURTYARD": ("CrtYd", LayerKind.COURTYARD, "Courtyard"),
}
_INSULATION = {"DIELCORE": "core", "DIELPREG": "prepreg", "DIELBASE": "base", "DIELADHV": "adhesive",
               "DIELBONDPLY": "bondply", "DIELCOVERLAY": "coverlay"}  # fmt: skip
#: Primitives for the clearances and targets of film plotters, which nobody draws copper with today.
_UNREAD = {"Thermal": "thermal relief", "Moire": "moire target", "Butterfly": "butterfly target", "Text": "text"}
#: What Altium and Allegro call having no net.
_NO_NET = re.compile(r"(No Net)?|Unused_[0-9A-F]{8,16}")


@dataclass(slots=True)
class _Land:
    """A pad as it is on one layer."""

    layer: str
    form: Form
    net: str | None = None
    pin: tuple[str, str] | None = None
    #: Pads with the same place and pin can still be two, of different padstacks: a thermal pad and the via in it.
    stack: str = ""
    used: bool = False

    @property
    def spot(self) -> geo.Vec:
        return self.form.place.at(0.0, 0.0)


@dataclass(slots=True)
class _Hole:
    at: geo.Vec
    status: str
    #: Along x and along y, before the turn. The same for a round one.
    size: geo.Vec
    turn: float = 0.0
    net: str | None = None
    span: tuple[str, str] | None = None
    used: bool = False


@dataclass(slots=True)
class _Bought:
    """What the parts list says about a part."""

    value: str | None = None
    properties: dict[str, str] = field(default_factory=dict)
    placed: bool = True
    package: str = ""


class _Spots[T]:
    """Things by where they are. What is within ``SAME`` of a place is at it."""

    CELL = 0.05

    def __init__(self) -> None:
        self._cells: dict[tuple[int, int], list[tuple[geo.Vec, T]]] = defaultdict(list)

    def add(self, at: geo.Vec, thing: T) -> None:
        self._cells[math.floor(at[0] / self.CELL), math.floor(at[1] / self.CELL)].append((at, thing))

    def at(self, spot: geo.Vec, reach: float = SAME) -> list[T]:
        (x0, x1), (y0, y1) = ([math.floor((v + d) / self.CELL) for d in (-reach, reach)] for v in spot)
        cells: Iterable[Iterable[tuple[geo.Vec, T]]] = self._cells.values()
        if (x1 - x0 + 1) * (y1 - y0 + 1) < len(self._cells):
            cells = (self._cells.get((x, y), ()) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1))
        return [thing for cell in cells for at, thing in cell if geo.distance(at, spot) <= reach]


# --------------------------------------------------------------------------- layers


class _Layers:
    """The file's layers under the model's names. Those that nothing was drawn on are listed when the model has a
    name of its own for them; of the file's other layers only what is used."""

    def __init__(self, nodes: Iterable[XMLNode], stack: list[XMLNode], log: WarningLog) -> None:
        self._log = log
        self.nodes: dict[str, XMLNode] = {}
        for node in nodes:
            self.nodes.setdefault(node.attrs.get("name", ""), node)
        self._index = {name: i for i, name in enumerate(self.nodes)}
        #: Altium has the core of the board as a CONDUCTOR, of FR-4 and on no side.
        materials = {n.attrs.get("layerOrGroupRef", ""): n.attrs.get("materialType", "").lower() for n in stack}
        copper = [
            name
            for name, node in self.nodes.items()
            if self.function(name) in _COPPER
            and node.attrs.get("side") != "NONE"
            and (not materials.get(name) or re.search(r"copper|\bcu\b", materials[name]))
        ]
        order = {name: i for i, name in enumerate(dict.fromkeys(n.attrs.get("layerOrGroupRef", "") for n in stack))}
        if all(name in order for name in copper):
            copper.sort(key=order.__getitem__)
        first = [n for n in copper if self.side(n) == Side.TOP]
        last = [n for n in copper if self.side(n) == Side.BOTTOM]
        if first and last and copper.index(first[0]) > copper.index(last[-1]):
            copper.reverse()  # listed from the bottom up
        inner = [n for n in copper if n not in first and n not in last]
        #: From top to bottom: the file's name -> the model's
        self.copper: dict[str, str] = {}
        ordered = [*first, *inner, *last]
        for i, name in enumerate(ordered):
            top = i == 0 and (len(ordered) > 1 or name not in last)
            bottom = i == len(ordered) - 1 and not top
            self.copper[name] = "F.Cu" if top else "B.Cu" if bottom else f"In{i}.Cu"

        self.used: dict[str, Layer] = {}
        for name in self.copper:
            self.name(name)
        for name in self.nodes:
            if self._canonical(name) is None or name in self.copper:
                continue
            listed = self.used[self.name(name)]
            if listed.index != self._index[name]:
                listed.user_name = f"{listed.user_name or listed.name}, {name}"[:64]

    def function(self, name: str) -> str:
        return self.nodes[name].attrs.get("layerFunction", "") if name in self.nodes else ""

    def side(self, name: str) -> Side:
        found = self.nodes[name].attrs.get("side", "") if name in self.nodes else ""
        return {"TOP": Side.TOP, "BOTTOM": Side.BOTTOM, "INTERNAL": Side.INNER}.get(found, Side.NONE)

    def negative(self, name: str) -> bool:
        return name in self.nodes and self.nodes[name].attrs.get("polarity") == "NEGATIVE"

    def _canonical(self, name: str) -> tuple[str, LayerKind, Side] | None:
        side, function = self.side(name), self.function(name)
        if name in self.copper:
            model = self.copper[name]
            return model, LayerKind.COPPER, {"F.Cu": Side.TOP, "B.Cu": Side.BOTTOM}.get(model, Side.INNER)
        if function == "BOARD_OUTLINE":
            return "Edge.Cuts", LayerKind.EDGE, Side.NONE
        if function in _SIDED and side in {Side.TOP, Side.BOTTOM}:
            short, kind, _ = _SIDED[function]
            return f"{'F' if side == Side.TOP else 'B'}.{short}", kind, side
        return None

    def name(self, ref: str) -> str:
        """What the model calls a layer, which is then one of the design's."""
        if ref not in self.nodes:
            self._log.warn("unlisted_layer", f"There are objects on layer '{ref[:64]}', which the file doesn't list")
            self.nodes[ref] = XMLNode("Layer", {"name": ref}, 0)
            self._index[ref] = len(self._index)
        kind = LayerKind.DOCUMENTATION if self.function(ref) == "DOCUMENT" else LayerKind.USER
        name, kind, side = self._canonical(ref) or (ref[:64], kind, Side.NONE)
        if (known := self.used.get(name)) is None:
            source = self.function(ref).lower() or None
            self.used[name] = Layer(index=self._index[ref], name=name, kind=kind, side=side, source_type=source,
                                    user_name=None if ref == name else ref[:64])  # fmt: skip
        elif known.index != self._index[ref] and self._canonical(ref) is None:  # an "In1.Cu" that isn't copper
            return self._second(ref, kind)
        return name

    def _second(self, ref: str, kind: LayerKind) -> str:
        name = f"{ref[:58]} ({self._index[ref]})"
        self.used.setdefault(
            name, Layer(index=self._index[ref], name=name, kind=kind, side=Side.NONE, user_name=ref[:64])
        )
        return name

    def listed(self) -> list[Layer]:
        """Copper from top to bottom, then the others as in the file."""
        order = {name: i for i, name in enumerate(self.copper.values())}
        return sorted(self.used.values(), key=lambda la: (order.get(la.name, len(order)), la.index))


# --------------------------------------------------------------------------- the board


class _Reader(WarningLog):
    def __init__(self, root: XMLNode, ecad: XMLNode, step: XMLNode) -> None:
        super().__init__()
        self.step = step
        header = ecad.child("CadHeader")
        self.header = header if header is not None else XMLNode("CadHeader", {}, ecad.line)
        self.unit = self._unit(self.header, 1.0)
        self.unread: Counter[str] = Counter()

        #: The dictionaries: what a reference stands for, and the units it is written in.
        self.standard = self._dictionary(root, "Standard")
        self.user = self._dictionary(root, "User")
        self.pens = self._dictionary(root, "LineDesc")
        self.fillings = self._dictionary(root, "FillDesc")

        stackups = list(ecad.within("CadData", "Stackup"))
        chosen = [s for s in stackups if s.attrs.get("name") == step.attrs.get("stackupRef")] or stackups
        if len(stackups) > 1:
            name = chosen[0].attrs.get("name", "the first")[:64]
            self.warn("other_stackups", f"The file has {len(stackups)} stackups; VIA shows {name}")
        self.stack = chosen[0] if chosen else None
        self.stack_layers = self._stack_layers()
        self.layers = _Layers(ecad.within("CadData", "Layer"), self.stack_layers, self)

        self.bought = self._parts_list(root)
        self.nets: dict[str, Net] = {}
        #: (part, pin) -> its net, where the netlist has it
        self.net_of: dict[tuple[str, str], str] = {}
        #: package -> pin -> where it is in the package
        self.pins: dict[str, dict[str, geo.Vec]] = {}
        self.package_of: dict[str, str] = {}
        self.parts: dict[str, Component] = {}
        self.components: list[Component] = []
        self.tracks: list[Track] = []
        self.vias: list[Via] = []
        self.zones: list[Zone] = []
        self.graphics: list[Graphic] = []
        self.edges: list[Graphic] = []
        self.lands: list[_Land] = []
        self.holes: list[_Hole] = []
        self.holes_at: _Spots[_Hole] = _Spots()
        #: Padstacks whose copper isn't around the hole
        self.off_centre: set[str] = set()
        self.misplaced = 0
        #: padstack -> its holes, for files without drill layers
        self.stack_holes: dict[str, list[tuple[geo.Vec, float, str]]] = {}
        self.anchors: dict[tuple[tuple[float, ...], ...], tuple[geo.Vec, geo.Vec]] = {}
        #: Layers drawn as a negative: what is on each, with its net.
        self.planes: dict[str, list[tuple[str, XMLNode]]] = defaultdict(list)
        #: A shape, turned, around a hole of some size: whether it goes all the way round.
        self.cleared: dict[tuple[object, ...], bool] = {}
        self.mirror_first = False
        self.software = next(root.within("HistoryRecord", "FileRevision", "SoftwarePackage"), None)
        #: A few things that KiCad writes need to be read as it means them.
        self.kicad = self.software is not None and self.software.attrs.get("name") == "KiCad"

    def _unit(self, node: XMLNode, default: float) -> float:
        raw = node.attrs.get("units")
        if raw is None:
            return default
        if raw not in _MM:
            raise UnsupportedFormatError(f"Line {node.line}: the units are '{raw[:40]}'")
        return _MM[raw]

    def _dictionary(self, root: XMLNode, what: str) -> dict[str, tuple[XMLNode, float]]:
        out: dict[str, tuple[XMLNode, float]] = {}
        for book in root.within("Content", f"Dictionary{what}"):
            unit = self._unit(book, self.unit)
            for entry in book.within(f"Entry{what}"):
                if entry.children:
                    out[entry.attrs.get("id", "")] = (entry.children[0], unit)
        return out

    def _stack_layers(self) -> list[XMLNode]:
        """From top to bottom, or from bottom to top: :class:`_Layers` finds out."""
        out: list[XMLNode] = []
        for group in self.stack.within("StackupGroup") if self.stack else ():
            layers = list(group.within("StackupLayer"))
            if all(as_number(la.attrs.get("sequence", "")) is not None for la in layers):
                layers.sort(key=lambda la: number(la, "sequence"))
            out += layers
        return out

    def read(self) -> None:
        for node in self.step.within("LogicalNet"):
            if (net := self._net(node.attrs.get("name"))) is not None:
                for pin in node.within("PinRef"):
                    self.net_of[pin.attrs.get("componentRef", ""), pin.attrs.get("pin", "")] = net
        for node in self.step.within("PhyNetGroup", "PhyNet"):
            self._net(node.attrs.get("name"))
        for package in self.step.within("Package"):
            self.attempt(package, self._package)
        for node in self.step.within("PadStackDef"):
            self.attempt(node, self._padstack_def)
        self.mirror_first = self._mirrors_first()
        for node in self.step.within("Component"):
            self.attempt(node, self._component)
        for i, node in enumerate(self.step.within("PadStack")):
            self._padstack(node, str(i))
        for node in self.step.within("LayerFeature"):
            self._layer(node)
        self._planes()
        self._pads()
        if self.misplaced:
            self.warn(
                "pads_misplaced",
                "KiCad writes turned pads with an off-centre hole in the wrong place: the copper of "
                f"{self.misplaced} pads isn't where it is in KiCad",
            )
        self._vias()
        self._rest()
        for what, tag in (("bend area", "BendArea"), ("stackup zone", "StackupZone"), ("wire bond", "Port")):
            if count := sum(1 for _ in self.step.within(tag)):
                self.unread[what] += count
        self.not_shown(self.unread)
        if any(zone.fills for zone in self.zones):
            self.warn("poured_copper", "The file has the copper that was poured, not the zones it came from: each "
                                       "separate area is listed as a zone")  # fmt: skip

    def _net(self, name: str | None) -> str | None:
        if name is None or _NO_NET.fullmatch(name):
            return None
        if name not in self.nets:
            self.nets[name] = Net(code=len(self.nets) + 1, name=name)
        return name

    # -------------------------------------------------------------- shapes
    def _pen(self, node: XMLNode, unit: float) -> float | None:
        """The width of the line that an element says it is drawn with."""
        for child in node.children:
            if child.tag == "LineDescRef":
                found = self.pens.get(child.attrs.get("id", ""))
                if found is None:
                    raise InvalidObjectError(f"line style '{child.attrs.get('id', '')[:40]}' isn't in the file")
                return number(found[0], "lineWidth", 0.0) * found[1]
            if child.tag == "LineDesc":
                return number(child, "lineWidth", 0.0) * unit
        return None

    def _fill(self, node: XMLNode) -> str:
        for child in node.children:
            if child.tag in {"FillDesc", "FillDescRef"}:
                found = (
                    child if child.tag == "FillDesc" else self.fillings.get(child.attrs.get("id", ""), (child, 1.0))[0]
                )
                return found.attrs.get("fillProperty", "FILL")
        return "FILL"

    def _forms(self, node: XMLNode, place: Place, unit: float, pen: float | None, depth: int = 0) -> Iterator[Form]:
        """The shapes that an element is or stands for. ``pen`` is the line width of the set it is in."""
        tag = node.tag
        if depth > 8:
            raise InvalidObjectError("its shapes refer to each other in a circle")
        if tag in {"StandardPrimitiveRef", "UserPrimitiveRef"}:
            name = node.attrs.get("id", "")
            entry = (self.standard if tag == "StandardPrimitiveRef" else self.user).get(name)
            if entry is None:
                raise InvalidObjectError(f"shape '{name[:40]}' isn't in the file")
            yield from self._forms(entry[0], place, entry[1], pen, depth + 1)
            return
        if tag == "UserSpecial":
            for child in node.children:
                yield from self._forms(child, place, unit, pen, depth + 1)
            return
        if tag in _UNREAD:
            self.unread[_UNREAD[tag]] += 1
            return
        if node.child("Xform") is not None:  # a shape can be turned in its own frame first
            place = next(Place.of(node, unit, self.mirror_first)).inside(place)
        own = self._pen(node, unit)
        width = own if own is not None else pen if pen is not None else 0.0
        if tag in {"Line", "Arc"}:
            a = (number(node, "startX") * unit, number(node, "startY") * unit)
            b = (number(node, "endX") * unit, number(node, "endY") * unit)
            steps: list[tuple[float, ...]] = [b]
            if tag == "Arc":
                centre = (number(node, "centerX") * unit, number(node, "centerY") * unit)
                steps = list(arc_steps(a, b, centre, yes(node, "clockwise")))
            yield Form("stroke", place, paths=[[a, *steps]], width=width)
            return
        if tag == "Polyline":
            yield Form("stroke", place, paths=[path_of(node, unit)], width=width)
            return
        if tag in {"Contour", "Outline", "Polygon"}:
            edge = node if tag == "Polygon" else node.child("Polygon")
            if edge is None:
                raise InvalidObjectError("it has no polygon")
            paths = [path_of(edge, unit), *(path_of(c, unit) for c in node.within("Cutout"))]
            if len(paths[0]) < 3 and not any(len(s) > 2 for s in paths[0]):
                raise InvalidObjectError("it has fewer than three corners")
            if edge is not node:
                own = self._pen(edge, unit)
                width = own if own is not None else width
                if edge.child("Xform") is not None:
                    place = next(Place.of(edge, unit, self.mirror_first)).inside(place)
            fill = self._fill(edge)
            form = Form("area", place, paths=paths, width=width)
        else:
            form = self._primitive(node, place, unit)
            form.width = own or 0.0
            fill = self._fill(node)
        if fill == "VOID":
            return
        form.hatched = fill in {"HATCH", "MESH"}
        form.filled = fill != "HOLLOW" and not form.hatched
        yield form

    def _primitive(self, node: XMLNode, place: Place, unit: float) -> Form:
        def size(*names: str) -> list[float]:
            found = [number(node, n) * unit for n in names]
            if min(found) <= 0:
                raise InvalidObjectError("it has no size")
            return found

        tag = node.tag
        if tag == "Circle":
            (d,) = size("diameter")
            return Form("circle", place, (d, d))
        if tag in {"Octagon", "Hexagon"}:
            (across,) = size("length")  # between two corners, one of which points up
            if tag == "Hexagon":
                return Form("area", place, paths=[regular(6, across)])
            flats = across * math.cos(math.pi / 8)
            eighth = Place(
                a=math.cos(math.pi / 8), b=-math.sin(math.pi / 8), c=math.sin(math.pi / 8), d=math.cos(math.pi / 8)
            )
            return Form("octagon", eighth.inside(place), (flats, flats))
        if tag == "Donut":
            outer, inner = size("outerDiameter", "innerDiameter")
            sides = {"ROUND": 0, "SQUARE": 4, "HEXAGON": 6, "OCTAGON": 8}.get(node.attrs.get("shape", ""))
            if sides is None or inner >= outer:
                raise InvalidObjectError("its rings make no shape")

            def ring(d: float) -> list[tuple[float, ...]]:
                return rounded(d, d, 0 if sides else d / 2) if sides in {0, 4} else regular(sides or 0, d)

            return Form("area", place, paths=[ring(outer), ring(inner)])
        if tag == "RectCorner":
            x1, y1, x2, y2 = (
                number(node, k) * unit for k in ("lowerLeftX", "lowerLeftY", "upperRightX", "upperRightY")
            )
            if x2 <= x1 or y2 <= y1:
                raise InvalidObjectError("it has no size")
            return Form("rect", Place((x1 + x2) / 2, (y1 + y2) / 2).inside(place), (x2 - x1, y2 - y1))
        if tag == "Triangle":
            w, h = size("base", "height")
            return Form("area", place, paths=[[(-w / 2, -h / 2), (w / 2, -h / 2), (0.0, h / 2), (-w / 2, -h / 2)]])
        if tag not in {"Oval", "RectCenter", "RectRound", "RectCham", "Diamond", "Ellipse"}:
            raise InvalidObjectError(f"VIA doesn't know the shape '{tag[:40]}'")
        w, h = size("width", "height")
        if tag == "Oval":
            return Form("oval", place, (w, h))
        if tag == "RectCenter":
            return Form("rect", place, (w, h))
        if tag == "Diamond":
            return Form("area", place, paths=[[(w / 2, 0.0), (0.0, h / 2), (-w / 2, 0.0), (0.0, -h / 2), (w / 2, 0.0)]])
        if tag == "Ellipse":
            turns = [math.radians(5 * i) for i in range(73)]
            return Form("area", place, paths=[[(w / 2 * math.cos(t), h / 2 * math.sin(t)) for t in turns]])
        named = [node.attrs.get(k) for k in ("lowerRight", "upperRight", "upperLeft", "lowerLeft")]
        # Without a word about any corner it is all of them; Allegro writes them so.
        corners = "".join("1" if v is not None and v.lower() in {"true", "1"} else "0" for v in named)
        corners = "1111" if named == [None] * 4 else corners
        r = min(number(node, "radius" if tag == "RectRound" else "chamfer") * unit, w / 2, h / 2)
        if corners == "0000" or r <= 0:
            return Form("rect", place, (w, h))
        if tag == "RectCham":
            return Form("chamfered_rect", place, (w, h), paths=[rounded(w, h, r, cut=True, corners=corners)])
        if corners != "1111":
            return Form("area", place, paths=[rounded(w, h, r, corners=corners)])
        return Form("roundrect", place, (w, h), corner=r)

    # --------------------------------------------------------------- parts
    def _parts_list(self, root: XMLNode) -> dict[str, _Bought]:
        out: dict[str, _Bought] = {}
        for item in root.within("Bom", "BomItem"):
            properties = {}
            if item.attrs.get("description"):
                properties["Description"] = item.attrs["description"]
            for kind in ("Textual", "Enumerated", "Measured"):
                for c in item.within("Characteristics", kind):
                    prefix = kind.lower()
                    name = c.attrs.get(f"{prefix}CharacteristicName", "").strip()
                    if name and (said := c.attrs.get(f"{prefix}CharacteristicValue", "").strip()):
                        properties[name[:128]] = f"{said} {c.attrs.get('engineeringUnitOfMeasure', '')}".strip()
            value = next((properties.pop(k) for k in list(properties) if k.lower() == "value"), None)
            for ref in item.within("RefDes"):
                out[ref.attrs.get("name", "")] = _Bought(
                    value, properties, yes(ref, "populate", True), ref.attrs.get("packageRef", "")
                )
        return out

    def _package(self, node: XMLNode) -> None:
        pins = self.pins.setdefault(node.attrs.get("name", ""), {})
        for pin in node.within("Pin"):
            for at in Place.of(pin, self.unit, mirror_first=True):
                pins.setdefault(pin.attrs.get("number", ""), (at.x, at.y))

    def _is_mirrored(self, node: XMLNode) -> bool:
        xform = node.child("Xform")
        turned_over = self.layers.side(node.attrs.get("layerRef", "")) == Side.BOTTOM
        return turned_over or (xform is not None and yes(xform, "mirror"))

    def _mirrors_first(self) -> bool:
        """Whether parts on the bottom are mirrored and then turned, or the other way round. The standard says turned
        first, and some tools do it differently; the pads show which is meant, as they are where they are."""
        placed: dict[str, tuple[dict[str, geo.Vec], Place, Place]] = {}
        for node in self.step.within("Component"):
            xform = node.child("Xform")
            pins = self.pins.get(node.attrs.get("packageRef", ""))
            if not pins or xform is None or not yes(xform, "mirror"):
                continue
            try:
                ways = [next(Place.of(node, self.unit, mirror_first)) for mirror_first in (False, True)]
            except InvalidObjectError:
                continue
            placed[node.attrs.get("refDes", "")] = (pins, ways[0], ways[1])
        votes = [0, 0]
        pads = (
            p
            for tag in ("LayerFeature", "PadStack")
            for holder in self.step.within(tag)
            for p in self._pad_nodes(holder)
        )
        for pad in pads if placed else ():
            ref, at = pad.child("PinRef"), pad.child("Location")
            part = placed.get(ref.attrs.get("componentRef", "")) if ref is not None else None
            if ref is None or at is None or part is None or ref.attrs.get("pin", "") not in part[0]:
                continue
            x, y = as_number(at.attrs.get("x", "")), as_number(at.attrs.get("y", ""))
            if x is None or y is None:
                continue
            pin = part[0][ref.attrs["pin"]]
            off = [geo.distance(way.to(*pin), (x * self.unit, y * self.unit)) for way in part[1:]]
            if abs(off[0] - off[1]) > 0.01:
                votes[off[1] < off[0]] += 1
        return votes[1] > votes[0] if votes != [0, 0] else self.kicad

    @staticmethod
    def _pad_nodes(holder: XMLNode) -> Iterator[XMLNode]:
        yield from holder.within("LayerPad")
        yield from holder.within("Set", "Pad")

    def _component(self, node: XMLNode) -> None:
        name, layer = node.attrs.get("refDes", ""), node.attrs.get("layerRef", "")
        place = next(Place.of(node, self.unit, self.mirror_first))
        xform = node.child("Xform")
        turn = number(xform, "rotation", 0.0) if xform is not None else 0.0
        bottom, mirrored = self.layers.side(layer) == Side.BOTTOM, self._is_mirrored(node)
        if not name:
            self.warn("missing_reference", f"Line {node.line}: a part has no reference")
        elif name in self.parts:
            self.warn("duplicate_reference", f"There are two parts called {name[:64]}; the pads are all in the first")
        bought = self.bought.get(name, _Bought())
        properties = dict(bought.properties)
        for a in node.within("NonstandardAttribute"):
            if a.attrs.get("name") and a.attrs.get("value"):
                properties.setdefault(a.attrs["name"][:128], a.attrs["value"])
        own = next((properties.pop(k) for k in list(properties) if k.lower() == "value"), None)
        package, part = node.attrs.get("packageRef", ""), node.attrs.get("part", "")
        if part and part != package and not self.kicad:  # KiCad makes it up from the footprint and the value
            properties.setdefault("Part", part)
        if mirrored:
            turn = 180 + turn if self.mirror_first else 180 - turn
        component = Component(
            reference=name,
            value=bought.value or own,
            footprint=bought.package or package,  # KiCad numbers the packages of the same footprint
            layer="B.Cu" if bottom else "F.Cu",
            side=Side.BOTTOM if bottom else Side.TOP,
            position=point(place.at(0.0, 0.0)),
            rotation=angle(turn),
            properties=properties,
        )
        self.components.append(component)
        self.parts.setdefault(name, component)
        self.package_of.setdefault(name, package)
        if not bought.placed:
            component.attributes.append("dnp")

    # -------------------------------------------------------------- layers
    def _padstack_def(self, node: XMLNode) -> None:
        name = node.attrs.get("name", "")
        self.stack_holes[name] = [
            (
                (number(h, "x", 0.0) * self.unit, number(h, "y", 0.0) * self.unit),
                number(h, "diameter") * self.unit,
                h.attrs.get("platingStatus", "PLATED"),
            )
            for h in node.within("PadstackHoleDef")
        ]
        if any(number(at, "x") or number(at, "y") for at in node.within("PadstackPadDef", "Location")):
            self.off_centre.add(name)

    def _padstack(self, node: XMLNode, stack: str) -> None:
        """A padstack where it stands on the board, as revisions A and B have it and Altium writes."""
        net = self._net(node.attrs.get("net"))
        for hole in node.within("LayerHole"):
            span = hole.child("Span")
            ends = (span.attrs.get("fromLayer", ""), span.attrs.get("toLayer", "")) if span is not None else None
            self.attempt(hole, lambda n, ends=ends: self._hole(n, net, ends))  # type: ignore[misc]
        for pad in node.within("LayerPad"):
            self.attempt(pad, lambda n: self._land(n, n.attrs.get("layerRef", ""), net, f"#{stack}", None))

    def _land(self, node: XMLNode, layer: str, net: str | None, stack: str, part: str | None) -> None:
        pin: tuple[str, str] | None = None
        if (ref := node.child("PinRef")) is not None:
            pin = (ref.attrs.get("componentRef") or part or "", ref.attrs.get("pin", ""))
        elif part and node.tag == "Pad":
            pin = (part, "")
        if pin is not None and pin[0] not in self.parts:
            if self.components:
                self.warn(
                    "unknown_part", f"Line {node.line}: a pad is of part '{pin[0][:64]}', which isn't on the board"
                )
            pin = None
        shape = next((c for c in node.children if c.tag not in {"Xform", "Location", "PinRef"}), None)
        if shape is None:
            raise InvalidObjectError("it has no shape")
        name = self.layers.name(layer)
        for place in Place.of(node, self.unit, self.mirror_first):
            for form in map(plain, merged(self._forms(shape, place, self.unit, None))):
                if net is None and pin is not None:
                    net = self.net_of.get(pin)
                self.lands.append(_Land(name, form, net, pin, node.attrs.get("padstackDefRef", stack)))

    def _hole(self, node: XMLNode, net: str | None, span: tuple[str, str] | None) -> None:
        d = number(node, "diameter") * self.unit
        if d <= 0:
            raise InvalidObjectError("it has no size")
        at = (number(node, "x") * self.unit, 0.0 - number(node, "y") * self.unit)
        size = (d, d)
        if node.attrs.get("type", "CIRCLE") != "CIRCLE":
            self.warn("hole_shape", f"A hole is {node.attrs['type'][:40]}; it is shown and measured round")
        self._add_hole(_Hole(at, node.attrs.get("platingStatus", "PLATED"), size, net=net, span=self._span(span)))

    def _add_hole(self, hole: _Hole) -> None:
        """Altium writes a hole twice, in its padstack and on a drill layer."""
        for known in self.holes_at.at(hole.at):
            if known.span == hole.span and geo.distance(known.size, hole.size) < SAME:
                known.net = known.net or hole.net
                return
        self.holes.append(hole)
        self.holes_at.add(hole.at, hole)

    def _span(self, ends: tuple[str, str] | None) -> tuple[str, str] | None:
        """The first and the last copper layer of a hole; without any it goes through the board."""
        names = [self.layers.copper[e] for e in ends or () if e in self.layers.copper]
        order = list(self.layers.copper.values())
        if len(names) == 2:
            first, last = sorted(names, key=order.index)
            return first, last
        return (order[0], order[-1]) if order else None

    def _slot(self, node: XMLNode, layer: str, net: str | None, span: tuple[str, str] | None) -> None:
        status = node.attrs.get("platingStatus", "NONPLATED")
        shapes = [c for c in node.children if c.tag not in {"Xform", "Location"}]
        for place in Place.of(node, self.unit, self.mirror_first):
            for shape in shapes:
                if shape.tag in {"MaterialCut", "MaterialLeft"}:
                    self.warn(
                        "slot_depth", "Some slots don't go through the whole board; they are shown as if they did"
                    )
                    continue
                if shape.tag == "Fill":
                    continue
                for form in merged(self._forms(shape, place, self.unit, None)):
                    if (found := obround(form)) is None:
                        self.warn(
                            "hole_shape", "A slot isn't straight with round ends; it is drawn, but isn't a hole here"
                        )
                        self.graphics += drawing(form, self.layers.name(layer))
                        continue
                    at, length, width, turn = found
                    self._add_hole(_Hole(at, status, (length, width), turn, net, self._span(span)))

    def _layer(self, feature: XMLNode) -> None:
        ref = feature.attrs.get("layerRef", "")
        sets = list(feature.within("Set"))
        if not sets:
            return
        ends: tuple[str, str] | None = None
        if ref in self.layers.nodes and (span := self.layers.nodes[ref].child("Span")) is not None:
            ends = (span.attrs.get("fromLayer", ""), span.attrs.get("toLayer", ""))
        copper = ref in self.layers.copper
        plane = copper and self.layers.negative(ref)
        cut = plane
        for node in sets:
            net = self._net(node.attrs.get("net"))
            part = node.attrs.get("componentRef")
            for hole in node.within("Hole"):
                self.attempt(hole, lambda n, net=net: self._hole(n, net, ends))  # type: ignore[misc]
            for tag in ("Slot", "SlotCavity"):
                for slot in node.within(tag):
                    self.attempt(slot, lambda n, net=net: self._slot(n, ref, net, ends))  # type: ignore[misc]
            drawn = [c for c in node.children if c.tag in {"Pad", "Features"} or c.tag.endswith(("Fiducial", "Mark"))]
            if plane:
                if net and drawn:
                    self.planes[ref].append((net, node))
                continue
            if drawn and node.attrs.get("polarity") == "NEGATIVE":
                cut = True  # takes away what was drawn before
                continue
            for child in drawn:
                if child.tag == "Features":
                    self.attempt(child, lambda n, s=node, net=net, part=part: self._features(n, s, ref, net, part))  # type: ignore[misc]
                else:
                    self.attempt(child, lambda n, net=net, part=part: self._land(n, ref, net, "", part))  # type: ignore[misc]
        if not cut:
            return
        if not copper:
            self.unread["negative drawing"] += 1
            return
        self.planes[ref] += []

    def _planes(self) -> None:
        """Layers that are drawn as a negative: there is copper, of the nets that are joined to it, but not where.

        Every pin is on such a layer, with its net: with a clearance, or joined to the copper.
        """
        if not self.planes:
            return
        listed = ", ".join(ref[:64] for ref in self.planes)
        self.warn(
            "negative_copper",
            f"Layer{'' if len(self.planes) == 1 else 's'} {listed}: copper is drawn there by taking it away, which VIA "
            "doesn't work out. What it connects isn't known.",
        )
        corners = [p for profile in self.step.within("Profile") for p in self._profile_ring(profile)]
        area = round(geo.polygon_area(corners), 6)
        for ref, drawn in self.planes.items():
            name = self.layers.name(ref)
            for zone in self.zones:
                if zone.layers == [name]:
                    zone.fills = None
            joined: dict[str, bool | None] = {}
            for net, node in drawn:
                if not joined.get(net):
                    found = self._joins(node)
                    joined[net] = joined.get(net) if found is None else found
            for net in [n for n, sure in joined.items() if sure] or [n for n, no in joined.items() if no is None]:
                outline = [point(p) for p in corners]
                self.zones.append(Zone(net=net, layers=[name], outline=outline, area=area, filled=True, fills=None))

    def _joins(self, node: XMLNode) -> bool | None:
        """Whether what is taken away here leaves copper at the edge of the hole: a thermal relief does, and so does a
        shape that is smaller than the hole. A clearance goes all the way round. None: there is no hole to tell."""
        if node.attrs.get("geometryUsage") == "THERMAL_RELIEF":
            return True
        said: bool | None = None
        for pad in node.within("Pad"):
            shape = next((c for c in pad.children if c.tag not in {"Xform", "Location", "PinRef"}), None)
            if shape is None:
                continue
            for place in Place.of(pad, self.unit, self.mirror_first):
                at = place.at(0.0, 0.0)
                sizes = [max(h.size) for h in self.holes_at.at(at)]
                sizes += [
                    d for off, d, _ in self.stack_holes.get(pad.attrs.get("padstackDefRef", ""), ()) if off == (0, 0)
                ]
                if not sizes:
                    continue
                key = (shape.attrs.get("id") or id(shape), sizes[0], place.a, place.b, place.c, place.d)
                if key not in self.cleared:
                    self.cleared[key] = self._clears(shape, place, at, sizes[0] / 2 + SAME)
                if not self.cleared[key]:
                    return True
                said = False
        return said

    def _clears(self, shape: XMLNode, place: Place, at: geo.Vec, r: float) -> bool:
        try:
            forms = list(merged(self._forms(shape, place, self.unit, None)))
        except InvalidObjectError:
            return False  # nobody can tell, and then the net is better unknown than unconnected
        areas = [form.rings()[0] for form in forms if form.kind != "stroke" and form.filled]
        rings = [slit(rings[0], rings[1:]) for rings in areas]
        return all(any(geo.inside(p, ring) for ring in rings) for p in geo.sample_circle(at, r, 60))

    def _features(self, node: XMLNode, owner: XMLNode, ref: str, net: str | None, part: str | None) -> None:
        layer = self.layers.name(ref)
        pen = self._pen(owner, self.unit)
        shapes = [c for c in node.children if c.tag not in {"Xform", "Location"}]
        component = self.parts.get(part) if part else None
        into = self.edges if layer == "Edge.Cuts" else component.graphics if component else self.graphics
        wired = ref in self.layers.copper and net is not None
        drawn = owner.attrs.get("geometryUsage") in {"TEXT", "GRAPHIC", "THIEVING"}
        for place in Place.of(node, self.unit, self.mirror_first):
            for form in merged(f for s in shapes for f in self._forms(s, place, self.unit, pen)):
                if wired and not drawn and form.kind == "stroke" and form.width > 0:
                    self._track(form, layer, net)
                elif wired and not drawn and form.kind == "area" and (form.filled or form.hatched):
                    self._area(form, layer, net)
                else:
                    if layer == "Edge.Cuts":
                        form.filled = False
                    # A drawing of a part has no net in the model, and copper with one has to be seen as such.
                    (self.graphics if wired else into).extend(drawing(form, layer, net if wired else None))

    def _track(self, form: Form, layer: str, net: str | None) -> None:
        for a, mid, b in strokes(form):
            self.tracks.append(
                Track(
                    kind="arc" if mid else "segment",
                    start=point(a),
                    end=point(b),
                    mid=point(mid) if mid else None,
                    width=round(form.width * form.place.scale, 6),
                    layer=layer,
                    net=net,
                    length=round(geo.arc_length(a, mid, b) if mid else geo.distance(a, b), 6),
                )
            )

    def _area(self, form: Form, layer: str, net: str | None) -> None:
        """An area of copper. The model has those in zones."""
        rings, arcs = form.rings()
        rings = [[(round(x, 4), round(y, 4)) for x, y in ring] for ring in rings]  # as ZoneFill keeps them
        whole = slit(rings[0], rings[1:])
        edge = outer_edge(rings[0])
        width = round(form.width * form.place.scale, 6)
        self.zones.append(
            Zone(
                net=net,
                layers=[layer],
                outline=[point(p) for p in edge],
                area=round(geo.polygon_area(edge), 6),
                filled=True,
                hatched=form.hatched,
                arcs=arcs,
                fills=None if form.hatched else [ZoneFill.of(layer, whole, width)],
            )
        )

    # ------------------------------------------------------- pads and vias
    def _pads(self) -> None:
        """Put the lands of each pin together, with the hole that goes through them."""
        #: What is at one place for one pin, by padstack.
        groups: list[dict[str, list[_Land]]] = []
        starts: _Spots[tuple[tuple[str, str], dict[str, list[_Land]]]] = _Spots()
        for land in self.lands:
            if land.pin is None:
                continue
            group = next((g for pin, g in starts.at(land.spot) if pin == land.pin), None)
            if group is None:
                group = {}
                groups.append(group)
                starts.add(land.spot, (land.pin, group))
            group.setdefault(land.stack, []).append(land)
        for group in groups:  # a land that doesn't say what padstack it is of goes with one that isn't on its layer
            for land in group.pop("", []) if len(group) > 1 else ():
                rest = [g for stack, g in group.items() if stack and all(la.layer != land.layer for la in g)]
                (rest[0] if rest else group.setdefault("", [])).append(land)
        order = {ref: list(self.pins.get(self.package_of[ref], ())) for ref in self.parts}
        copper = set(self.layers.copper.values())
        made: dict[str, list[Pad]] = defaultdict(list)
        for lands in (stack for group in groups for stack in group.values()):
            on: dict[str, list[_Land]] = defaultdict(list)
            for land in lands:
                land.used = True
                on[land.layer].append(land)
            deepest = max((len(v) for k, v in on.items() if k in copper), default=max(len(v) for v in on.values()))
            for i in range(deepest):
                pile = [v[i] for v in on.values() if len(v) > i]
                ref, _ = pile[0].pin or ("", "")
                made[ref].append(self._pad(pile, self.parts[ref], copper))
        for ref, pads in made.items():
            part = self.parts[ref]
            rank = {pin: i for i, pin in enumerate(order[ref])}
            part.pads += sorted(pads, key=lambda p: rank.get(p.number, len(rank)))
        for part in self.components:
            kinds = {p.type for p in part.pads}
            if PadType.THROUGH_HOLE in kinds:
                part.attributes.insert(0, "through_hole")
            elif PadType.SMD in kinds:
                part.attributes.insert(0, "smd")

    def _pad(self, pile: list[_Land], part: Component, copper: set[str]) -> Pad:
        on = {land.layer: land for land in pile}
        order = [n for n in self.layers.copper.values() if n in on]
        side = "B" if part.side == Side.BOTTOM else "F"
        main = on.get(f"{side}.Cu") or (on[order[0]] if order else pile[0])
        various = any(self._differs(on[n].form, main.form) for n in order)
        if various:  # the model has one shape for all layers: the smallest, and what is larger is drawn on its layer
            main = min((on[n] for n in order), key=lambda la: math.prod(self._size(la.form)) * la.form.place.scale**2)
        _, number_ = main.pin or ("", "")
        shape = main.form.kind if main.form.kind != "area" else "custom"
        middle, size = main.form.box() if shape != "custom" else self._anchor(main.form)
        at, scale = main.form.place.at(*middle), main.form.place.scale
        turn = 0.0 if shape == "circle" else main.form.place.turn
        pen = main.form.width if main.form.filled else 0.0
        w, h = ((s + (pen if shape != "custom" else 0.0)) * scale for s in size)

        net = next((la.net for la in pile if la.net), None)
        self.misplaced += self.kicad and main.stack in self.off_centre and main.form.place.turn != 0
        for name in order if various or shape == "custom" else ():
            # A custom pad is a rectangle in the middle of the copper, and this is the copper.
            if shape == "custom" or self._differs(on[name].form, main.form):
                self.graphics += drawing(on[name].form, name, net)

        hole = self._hole_of(main, order)
        drill, kind = None, PadType.SMD
        if hole is not None:
            hole.used = True
            kind = PadType.NPTH if hole.status == "NONPLATED" else PadType.THROUGH_HOLE
            (along, across), offset = hole.size, None
            if along != across and abs((hole.turn - turn + 45) % 180 - 45) > 45:
                along, across = across, along
            if kind == PadType.NPTH and not order:  # there is only the opening in the mask: no copper
                shape, turn = ("circle", 0.0) if along == across else ("oval", hole.turn)
                (along, across), (w, h), at = hole.size, hole.size, hole.at
            if self.kicad and order and along != across and geo.distance((along, across), (w, h)) < SAME:
                self.warn("slot_size", "KiCad 9 writes slots as large as their pads, so VIA leaves them out. KiCad 10 "
                                       "writes them as they are.")  # fmt: skip
                hole = None
            elif geo.distance(hole.at, at) > SAME:  # the copper is moved along the pad's own axes, the hole isn't
                offset = point(geo.rotate((at[0] - hole.at[0], at[1] - hole.at[1]), -turn))
                at = hole.at
            if hole is not None:
                slot = round(across, 6) if along != across else None
                drill = Drill(diameter=round(along, 6), slot_length=slot, offset=offset)
        elif len(order) > 1:
            kind = PadType.THROUGH_HOLE
            self.warn(
                "missing_drill",
                f"Pad {number_[:40]} of {part.reference[:64]} is on several layers, and the file has no hole for it",
            )
        if self.kicad and re.fullmatch(r"(NPTH|PAD)\d+", number_):
            number_ = ""  # a pin needs a name in this format, so KiCad makes one up

        margins: dict[str, float | None] = {}
        for what in ("Mask", "Paste"):
            land = on.get(f"{side}.{what}") or on.get(f"F.{what}") or on.get(f"B.{what}")
            same = land is not None and bool(order) and land.form.kind == main.form.kind
            if land is None or not same:
                margins[what] = None
                continue
            grown = [
                (m * land.form.place.scale - (s + pen) * scale) / 2
                for m, s in zip(land.form.box()[1], main.form.box()[1], strict=True)
            ]
            margins[what] = round(sum(grown) / 2, 6) if abs(grown[0] - grown[1]) < ROUNDED else None
        others = sorted((n for n in on if n not in copper), reverse=True)
        return Pad(
            number=number_,
            type=kind,
            shape=shape,
            position=point(at),
            rotation=turn,
            size=point((w, h)),
            layers=[*(self.layers.copper.values() if kind == PadType.NPTH else order), *others],
            net=net or (hole.net if hole else None),
            drill=drill,
            roundrect_ratio=round(main.form.corner / min(size), 6) if shape == "roundrect" else None,
            solder_mask_margin=margins["Mask"],
            solder_paste_margin=margins["Paste"],
        )

    def _size(self, form: Form) -> geo.Vec:
        """Of the shape, or of a rectangle in it."""
        return self._anchor(form)[1] if form.kind == "area" else form.box()[1]

    def _anchor(self, form: Form) -> tuple[geo.Vec, geo.Vec]:
        """The same shape is used by many pads."""
        key = tuple(step for path in form.paths for step in path)
        if key not in self.anchors:
            self.anchors[key] = anchor(form)
        return self.anchors[key]

    @staticmethod
    def _differs(a: Form, b: Form) -> bool:
        return a.kind != b.kind or geo.distance(a.box()[1], b.box()[1]) > SAME

    def _hole_of(self, land: _Land, order: list[str]) -> _Hole | None:
        """The hole of a pad: at its place or, when the copper isn't around the middle of it, somewhere in the pad."""
        at = land.spot
        here = [h for h in self.holes_at.at(at) if not h.used]
        # An SMD pad can have a via in it, which is then somebody else's hole.
        mine = [h for h in here if not h.status.startswith("VIA") or len(order) > 1]
        if mine:
            return min(mine, key=lambda h: h.status.startswith("VIA"))
        if len(order) < 2:
            return None
        _, (w, h) = land.form.box()
        reach = math.hypot(w, h) / 2 * land.form.place.scale
        inside = [
            x for x in self.holes_at.at(at, reach)
            if not x.used and not x.status.startswith("VIA") and self._within(x.at, land.form)
        ]  # fmt: skip
        if inside:
            return min(inside, key=lambda x: geo.distance(x.at, at))
        return self._own_hole(land)

    @staticmethod
    def _within(spot: geo.Vec, form: Form) -> bool:
        middle, (w, h) = form.box()
        at = form.place.at(*middle)
        x, y = geo.rotate((spot[0] - at[0], spot[1] - at[1]), -form.place.turn)
        return abs(x) <= w / 2 * form.place.scale and abs(y) <= h / 2 * form.place.scale

    def _own_hole(self, land: _Land) -> _Hole | None:
        """The hole in the definition of a land's padstack, for files that have holes only there."""
        for (x, y), d, status in self.stack_holes.get(land.stack, ())[:1]:
            hole = _Hole(land.form.place.at(x, y), status, (d, d), net=land.net, span=self._span(None))
            self.holes.append(hole)
            self.holes_at.add(hole.at, hole)
            return hole
        return None

    def _vias(self) -> None:
        copper = list(self.layers.copper.values())
        lands: _Spots[_Land] = _Spots()
        for land in self.lands:
            if land.pin is None and land.layer in copper:
                lands.add(land.spot, land)
        if not self.holes:
            for land in self.lands:
                if land.pin is None and land.layer in copper and not self.holes_at.at(land.spot):
                    self._own_hole(land)
        unnamed = bare = 0
        for hole in self.holes:
            if hole.used or hole.status == "NONPLATED" or hole.size[0] != hole.size[1] or hole.span is None:
                continue
            first, last = hole.span
            through = copper[copper.index(first) : copper.index(last) + 1]
            mine = sorted(
                (la for la in lands.at(hole.at) if la.layer in through), key=lambda la: copper.index(la.layer)
            )
            if not mine and not hole.status.startswith("VIA"):
                continue
            hole.used = True
            unnamed += not hole.status.startswith("VIA")
            bare += not mine
            for land in mine:
                land.used = True
            net = hole.net or next((la.net for la in mine if la.net), None)
            # The model has one ring for all layers: the smallest. Test pads and the like are drawn on their layer.
            rings = [min(self._size(la.form)) * la.form.place.scale for la in mine]
            ring = min(rings, default=hole.size[0])
            for land, size in zip(mine, rings, strict=True):
                if land.form.kind != "circle" or size - ring > SAME:
                    self.graphics += drawing(land.form, land.layer, net)
            self.vias.append(
                Via(
                    position=point(hole.at),
                    diameter=round(ring, 6),
                    drill=round(hole.size[0], 6),
                    layers=[first, last],
                    net=net,
                    via_type="through" if hole.span == (copper[0], copper[-1]) else "blind",
                )
            )
        if unnamed:
            self.warn("plated_holes", f"{unnamed} plated holes aren't in a part; they are listed as vias")
        if bare:
            self.warn(
                "via_land", f"{bare} vias have no copper around their hole in the file; they are shown as large as it"
            )

    def _rest(self) -> None:
        """Lands without a pin or a hole (fiducials, test points, openings), and holes without either."""
        copper = set(self.layers.copper.values())
        for land in self.lands:
            if not land.used:
                self.graphics += drawing(land.form, land.layer, land.net if land.layer in copper else None)
        loose = []
        for hole in self.holes:
            if hole.used:
                continue
            (w, h), plated = hole.size, hole.status != "NONPLATED"
            loose.append(
                Pad(
                    number="",
                    type=PadType.THROUGH_HOLE if plated else PadType.NPTH,
                    shape="circle" if w == h else "oval",
                    position=point(hole.at),
                    rotation=hole.turn,
                    size=point((w, h)),
                    layers=[*self.layers.copper.values(), *(m for m in ("F.Mask", "B.Mask") if m in self.layers.used)],
                    net=hole.net,
                    drill=Drill(diameter=round(w, 6), slot_length=round(h, 6) if w != h else None),
                )
            )
        add_loose_holes(loose, self.components, self)

    # ------------------------------------------------------------- outline
    def _profile_ring(self, profile: XMLNode) -> list[geo.Vec]:
        polygon = profile.child("Polygon")
        try:
            forms = list(self._forms(polygon, HERE, self.unit, None)) if polygon is not None else []
        except InvalidObjectError:
            return []
        return forms[0].rings()[0][0] if forms else []

    def outline(self) -> BoardOutline:
        """The board's edge: its profile, or the drawings of the outline layer when they say more. KiCad leaves the
        cut-outs of the board out of the profile."""
        profile: list[Graphic] = []

        def read(node: XMLNode) -> None:
            for part in node.children:
                if part.tag not in {"Polygon", "Cutout"}:
                    continue
                place = next(Place.of(part, self.unit, self.mirror_first))
                form = Form("stroke", place, paths=[path_of(part, self.unit)])
                if (path := form.paths[0])[0][:2] != path[-1][:2]:
                    path.append(path[0][:2])
                profile.extend(drawing(form, "Edge.Cuts"))

        for node in self.step.within("Profile"):
            self.attempt(node, read)
        drawn, _ = board_outline(self.edges)
        plain, _ = board_outline(profile)
        ends = [list(b.model_dump().values()) for b in (drawn.bbox, plain.bbox) if b]
        fits = len(ends) == 2 and all(abs(a - b) < 0.1 for a, b in zip(*ends, strict=True))
        if profile and not (drawn.closed and fits and (drawn.area or 0) <= (plain.area or 0) * 1.001):
            if self.edges:
                self.graphics += [g.model_copy(update={"layer": self._edge_layer()}) for g in self.edges]
            self.edges = profile
        self.layers.used.setdefault(
            "Edge.Cuts", Layer(index=len(self.layers.nodes), name="Edge.Cuts", kind=LayerKind.EDGE, side=Side.NONE)
        )
        return outline_of(self.edges, self, "the profile")

    def _edge_layer(self) -> str:
        """A layer for what is on the outline layer and isn't the outline."""
        ref = next(n for n in self.layers.nodes if self.layers.function(n) == "BOARD_OUTLINE")
        name = ref if ref != "Edge.Cuts" else "Outline drawings"
        index = len(self.layers.nodes) + 1
        self.layers.used.setdefault(
            name[:64], Layer(index=index, name=name[:64], kind=LayerKind.DOCUMENTATION, side=Side.NONE)
        )
        return name[:64]

    # ------------------------------------------------------------- stackup
    def stackup(self) -> tuple[Stackup | None, float | None]:
        """The physical layers, and how thick the board is."""
        specs: dict[str, XMLNode] = {s.attrs.get("name", ""): s for s in self.header.within("Spec")}
        found: list[StackupLayer] = []
        for node in self.stack_layers:
            ref = node.attrs.get("layerOrGroupRef", "")
            function = self.layers.function(ref)
            thickness = (as_number(node.attrs.get("thickness", "")) or 0.0) * self.unit
            material = {
                k: v
                for part in (self.layers.nodes.get(ref), node)
                if part is not None
                for k, v in self._material(part, ref, specs).items()
            }
            side = self.layers.side(ref)
            if ref in self.layers.copper:
                name, kind = self.layers.copper[ref], "copper"
            elif function in _SIDED and side in {Side.TOP, Side.BOTTOM}:
                name = self.layers.name(ref)
                kind = f"{'Top' if side == Side.TOP else 'Bottom'} {_SIDED[function][2]}"
            elif function in _INSULATION or (function in _COPPER and thickness):
                name, kind = ref, _INSULATION.get(function, "dielectric")
            elif thickness:
                name, kind = ref, function.lower() or "other"
            else:
                continue  # a drawing that a tool lists here too
            words = node.attrs.get("materialType") or material.get("material")
            if words and words.lower() in {"copper", "soldermask"}:
                words = None
            found.append(
                StackupLayer(
                    name=name[:64],
                    type=kind,
                    thickness=round(thickness, 6) or None,
                    material=words[:128] if words else None,
                    epsilon_r=as_number(material.get("DIELECTRIC_CONSTANT", "")),
                    loss_tangent=as_number(material.get("LOSS_TANGENT", "")),
                )
            )
        order = [la.name for la in found if la.type == "copper"]
        if order and order != [n for n in self.layers.copper.values() if n in order]:
            found.reverse()
        whole = as_number(self.stack.attrs.get("overallThickness", "")) if self.stack else None
        total = round((whole or 0.0) * self.unit, 6) or round(sum(la.thickness or 0.0 for la in found), 6)
        if not any(la.thickness or la.material or la.epsilon_r for la in found):
            return None, total or None
        return Stackup(layers=found), total or None

    @staticmethod
    def _material(node: XMLNode, ref: str, specs: dict[str, XMLNode]) -> dict[str, str]:
        """What the specifications that a layer refers to say about its material."""
        out: dict[str, str] = {}
        for link in node.within("SpecRef"):
            name = link.attrs.get("id", "")
            spec = specs.get(name)
            if spec is None and name == f"SPEC_{ref}":  # KiCad: the specification of layer X is called X_1
                same = re.compile(
                    re.escape(re.sub(r"_\d+$", "", ref) if re.search(r"_\d+_\d+_\d+$", ref) else ref) + r"_\d+$"
                )
                spec = next((s for n, s in specs.items() if same.match(n)), None)
            for part in spec.children if spec is not None else ():
                values = [p.attrs.get("value") or p.attrs.get("text") or "" for p in part.within("Property")]
                if part.tag == "Dielectric" and values:
                    out.setdefault(part.attrs.get("type", ""), values[0])
                elif part.tag == "General" and part.attrs.get("type") == "MATERIAL" and values and values[0]:
                    out.setdefault("material", values[0])
        return out


def _board(ecad: XMLNode, log: list[tuple[str, str]]) -> XMLNode:
    """The step that is the board. The others are the panels it is made in, test coupons and so on."""
    steps = list(ecad.within("CadData", "Step"))
    names = {s.attrs.get("name", "") for s in steps}

    def content(step: XMLNode) -> tuple[int, int]:
        parts = sum(1 for _ in step.within("Component"))
        return parts, sum(len(f.children) for f in step.within("LayerFeature"))

    board = max(steps, key=content)
    copies = [r for s in steps for r in s.within("StepRepeat") if r.attrs.get("stepRef") == board.attrs.get("name")]
    if copies:
        count = sum(
            int(as_number(r.attrs.get("nx", "")) or 1) * int(as_number(r.attrs.get("ny", "")) or 1) for r in copies
        )
        log.append(("panel", f"The file has a panel with {count} copies of the board; VIA shows one board"))
    elif others := sorted(names - {board.attrs.get("name", "")}):
        listed = ", ".join(n[:64] for n in others[:3]) + (" and others" if len(others) > 3 else "")
        log.append(
            ("other_steps", f"VIA shows {board.attrs.get('name', 'one board')[:64]}; the file also has {listed}")
        )
    return board


class IPC2581Adapter(PCBAdapter):
    format_id = "ipc2581"
    display_name = "IPC-2581 board"
    extensions = (".xml", ".cvg")
    y_axis = "up"

    def sniff(self, head: bytes) -> bool:
        return head.lstrip(b"\xef\xbb\xbf").lstrip().startswith(b"<") and _ROOT.search(head) is not None

    def parse(self, data: bytes, filename: str | None = None) -> PCBDesign:
        folds = dict.fromkeys(("Polygon", "Cutout", "Polyline"), fold_path)
        try:
            root = parse_xml(data, folds)
        except XMLParseError as exc:
            raise UnsupportedFormatError(f"Malformed IPC-2581 file: {exc}") from exc
        if root.tag != "IPC-2581":
            raise UnsupportedFormatError("Not an IPC-2581 file: its top-level element is not 'IPC-2581'")
        ecad = next(iter(root.within("Ecad")), None)
        notes: list[tuple[str, str]] = []
        mode = next((m.attrs.get("mode", "") for m in root.within("Content", "FunctionMode")), "")
        only = {"BOM": "only a parts list", "STACKUP": "only a stackup", "STENCIL": "only solder paste"}.get(mode)
        if ecad is None or mode == "STACKUP" or next(ecad.within("CadData", "Step"), None) is None:
            raise UnsupportedFormatError(
                f"This IPC-2581 file holds {only or 'no board'}. Export the whole design and upload that."
            )
        reader = _Reader(root, ecad, _board(ecad, notes))
        for code, message in notes:
            reader.warn(code, message)
        revision = root.attrs.get("revision", "")
        if revision not in _REVISIONS:
            reader.warn("unknown_revision", f"The file is IPC-2581 revision '{revision[:16]}'; VIA knows A, B and C")
        if not reader.layers.copper:
            raise UnsupportedFormatError(
                f"This IPC-2581 file holds {only or 'no copper layers'}. Export the whole design and upload that."
            )
        reader.read()
        outline = reader.outline()
        if not (reader.components or reader.tracks or reader.vias or reader.zones or reader.graphics or reader.edges):
            raise UnsupportedFormatError(
                "This IPC-2581 file holds only layers, with nothing on them. Export the whole design and upload that."
            )
        if mode in {"ASSEMBLY", "TEST"} and reader.stack is None and len(reader.layers.copper) < 3:
            reader.warn(
                "outer_copper_only",
                "This is an export for assembly or test and has only the outer copper layers. The board may have inner "
                "ones, so VIA can't tell what is connected. Export the whole design to see all of it.",
            )
        stackup, thickness = reader.stackup()
        constraints = DesignConstraints(board_thickness=thickness)
        parts = (reader.components, reader.tracks, reader.vias, reader.zones)
        assign_ids(*parts, [*reader.graphics, *reader.edges])
        layers, nets = reader.layers.listed(), list(reader.nets.values())
        stats, net_stats = design_stats(layers, nets, *parts, outline, thickness)
        reader.finish_warnings()
        software = reader.software
        return PCBDesign(
            source=SourceInfo(
                format=self.format_id,
                format_version=revision[:16] or None,
                generator=(software.attrs.get("name") or None) if software else None,
                generator_version=(software.attrs.get("revision") or None) if software else None,
                filename=filename,
                sha256=hashlib.sha256(data).hexdigest(),
                size_bytes=len(data),
                y_axis=self.y_axis,
            ),
            layers=layers,
            nets=nets,
            components=reader.components,
            tracks=reader.tracks,
            vias=reader.vias,
            zones=reader.zones,
            graphics=reader.graphics,
            outline=outline,
            stackup=stackup,
            constraints=constraints,
            bbox=outline.bbox or content_bbox(reader.components, reader.tracks, reader.vias, reader.graphics),
            stats=stats,
            net_stats=net_stats,
            warnings=reader.warnings,
        )
