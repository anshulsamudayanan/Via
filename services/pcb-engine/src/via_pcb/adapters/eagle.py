"""EAGLE ``.brd`` adapter.

Supports the XML board files that EAGLE 6 and later and Fusion write. EAGLE 5 and older used a binary
format with the same extension; those files are recognised and refused with what to do about it.

What is extracted (and only this, see docs/ENGINEERING.md): layers, signals, elements with the pads and
drawings of their packages, tracks (straight and curved), vias, polygons, restrict areas, drawings and texts
of the board, holes, the outline (Dimension layer), net classes and the design rules the model has a field for.

Not extracted: names, values and other texts of parts, dimensions and frames (named in a warning), the copper
of polygons (EAGLE computes it when it opens a board and doesn't store it), line styles, 3D packages, the
autorouter's setup and approved errors.

EAGLE's Y axis points up. The model's always points down, so every point is read as (x, -y). Angles keep
their sign: counter-clockwise on screen in both.
"""

from __future__ import annotations

import hashlib
import math
import re
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from via_pcb import geometry as geo
from via_pcb.adapters.base import PCBAdapter, UnsupportedFormatError
from via_pcb.adapters.common import WarningLog, angle, assign_ids, content_bbox, outline_of, point
from via_pcb.models import (
    Component,
    DesignConstraints,
    DesignRules,
    Drill,
    Graphic,
    KeepoutRules,
    Layer,
    LayerKind,
    Net,
    NetClass,
    Pad,
    PadType,
    PCBDesign,
    Side,
    SourceInfo,
    Stackup,
    StackupLayer,
    Text,
    Track,
    Via,
    Zone,
)
from via_pcb.parser import XMLNode, XMLParseError, parse_xml
from via_pcb.stats import design_stats

#: How the binary files of EAGLE 5 and older begin.
_BINARY = (b"\x10\x00", b"\x10\x80")

TOP, BOTTOM = 1, 16
PADS, VIAS, AIRWIRES = 17, 18, 19  # EAGLE shows these on layers of their own; nothing is drawn there
T_RESTRICT, B_RESTRICT, V_RESTRICT = 41, 42, 43

#: EAGLE's own layers that mean the same as one of the model's canonical names.
_CANONICAL: dict[int, tuple[str, LayerKind, Side]] = {
    20: ("Edge.Cuts", LayerKind.EDGE, Side.NONE),
    21: ("F.SilkS", LayerKind.SILKSCREEN, Side.TOP),
    22: ("B.SilkS", LayerKind.SILKSCREEN, Side.BOTTOM),
    25: ("F.SilkS", LayerKind.SILKSCREEN, Side.TOP),
    26: ("B.SilkS", LayerKind.SILKSCREEN, Side.BOTTOM),
    27: ("F.Fab", LayerKind.FABRICATION, Side.TOP),
    28: ("B.Fab", LayerKind.FABRICATION, Side.BOTTOM),
    29: ("F.Mask", LayerKind.SOLDER_MASK, Side.TOP),
    30: ("B.Mask", LayerKind.SOLDER_MASK, Side.BOTTOM),
    31: ("F.Paste", LayerKind.SOLDER_PASTE, Side.TOP),
    32: ("B.Paste", LayerKind.SOLDER_PASTE, Side.BOTTOM),
    35: ("F.Adhes", LayerKind.ADHESIVE, Side.TOP),
    36: ("B.Adhes", LayerKind.ADHESIVE, Side.BOTTOM),
    39: ("F.CrtYd", LayerKind.COURTYARD, Side.TOP),
    40: ("B.CrtYd", LayerKind.COURTYARD, Side.BOTTOM),
    51: ("F.Fab", LayerKind.FABRICATION, Side.TOP),
    52: ("B.Fab", LayerKind.FABRICATION, Side.BOTTOM),
}
#: What the other layers are, as far as EAGLE says. They keep their names.
_OTHER = {47: LayerKind.DOCUMENTATION, 48: LayerKind.DOCUMENTATION, 49: LayerKind.DOCUMENTATION}
#: The layers that change places when a part is put on the other side.
_PAIRS = ((1, 16), (21, 22), (23, 24), (25, 26), (27, 28), (29, 30), (31, 32), (33, 34), (35, 36), (37, 38),
          (39, 40), (41, 42), (51, 52))  # fmt: skip
_FLIPPED = {a: b for pair in _PAIRS for a, b in (pair, pair[::-1])}

_LENGTH = re.compile(r"\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*(mm|mic|mil|inch)?\s*$")
_MM = {None: 1.0, "mm": 1.0, "mic": 0.001, "mil": 0.0254, "inch": 25.4}
_NUMBER = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")
_ROTATION = re.compile(r"([SM]*)R(\d+\.?\d*|\.\d+)$")
#: No board is a kilometre long; what is beyond that can't be measured or drawn.
_FAR = 1e6

#: Between copper of different signals. The rules that start with mdSmd are for objects of the same signal.
_CLEARANCES = ("mdWireWire", "mdWirePad", "mdWireVia", "mdPadPad", "mdPadVia", "mdViaVia")

_ALIGN = {
    "bottom-left": ("left", "bottom"), "bottom-center": ("center", "bottom"), "bottom-right": ("right", "bottom"),
    "center-left": ("left", "center"), "center": ("center", "center"), "center-right": ("right", "center"),
    "top-left": ("left", "top"), "top-center": ("center", "top"), "top-right": ("right", "top"),
}  # fmt: skip
_OPPOSITE = {"left": "right", "right": "left", "top": "bottom", "bottom": "top", "center": "center"}


class _InvalidError(ValueError):
    """An object that can't be read; it is left out and named in a warning."""


# --------------------------------------------------------------------------- values


def _number(node: XMLNode, name: str, default: float | None = None) -> float:
    raw = node.attrs.get(name)
    if raw is None and default is not None:
        return default
    if raw is None:
        raise _InvalidError(f"no '{name}'")
    if not _NUMBER.match(raw.strip()) or not abs(value := float(raw)) < _FAR:
        raise _InvalidError(f"'{name}' is '{raw[:40]}'")
    return value


def _length(raw: str) -> float | None:
    """A length as design rules have it, e.g. "10mil", in mm."""
    m = _LENGTH.match(raw)
    value = float(m.group(1)) * _MM[m.group(2)] if m else math.inf
    return round(value, 6) if abs(value) < _FAR else None


def _layer(node: XMLNode) -> int:
    return int(_number(node, "layer"))


def _yes(node: XMLNode, name: str, default: bool) -> bool:
    return node.attrs.get(name, "yes" if default else "no") == "yes"


def _rotation(node: XMLNode) -> tuple[float, bool, bool]:
    """``rot="SMR90"``: degrees, mirrored, and spin (a text that may stand upside down)."""
    raw = node.attrs.get("rot", "R0")
    if (m := _ROTATION.match(raw)) is None:
        raise _InvalidError(f"'rot' is '{raw[:40]}'")
    return float(m.group(2)) % 360, "M" in m.group(1), "S" in m.group(1)


def _clamp(low: float, value: float, high: float) -> float:
    return min(max(low, value), high)


@dataclass(frozen=True)
class _Place:
    """Where a part is, in EAGLE's coordinates: turned first, then mirrored left to right, then moved."""

    x: float = 0.0
    y: float = 0.0
    degrees: float = 0.0
    mirrored: bool = False

    def at(self, x: float, y: float) -> geo.Vec:
        """A point of the package in the model's coordinates."""
        a = math.radians(self.degrees)
        rx, ry = x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)
        return (self.x + (-rx if self.mirrored else rx), 0.0 - self.y - ry)  # 0.0 so that it is never -0.0

    def turned(self, degrees: float = 0.0) -> float:
        """The angle, seen from above the board, of something that is turned by this much in its package."""
        total = self.degrees + degrees
        return angle(180 - total if self.mirrored else total)

    def layer(self, number: int) -> int:
        return _FLIPPED.get(number, number) if self.mirrored else number


_BOARD = _Place()


def _bulge(a: geo.Vec, b: geo.Vec, curve: float) -> geo.Vec:
    """The middle of an arc from ``a`` to ``b`` that turns by ``curve`` degrees, counter-clockwise when positive
    (in EAGLE's coordinates)."""
    if not abs(curve) < 360:
        raise _InvalidError(f"'curve' is {curve:g}")
    t = math.tan(math.radians(curve) / 4) / 2
    return ((a[0] + b[0]) / 2 + (b[1] - a[1]) * t, (a[1] + b[1]) / 2 - (b[0] - a[0]) * t)


class _Rules:
    """The parameters of ``<designrules>``. What a file leaves out is as in the rules EAGLE comes with."""

    def __init__(self, node: XMLNode | None) -> None:
        params = node.within("param") if node is not None else ()
        self._raw = {p.attrs.get("name", ""): p.attrs.get("value", "") for p in params}

    def length(self, name: str, default: float = 0.0) -> float:
        found = _length(self._raw.get(name, ""))
        return default if found is None else found

    def lengths(self, name: str) -> list[float | None]:
        return [_length(v) for v in self._raw.get(name, "").split()]

    def number(self, name: str, default: float) -> float:
        raw = self._raw.get(name, "").strip()
        return float(raw) if _NUMBER.match(raw) and abs(float(raw)) < _FAR else default

    def text(self, name: str) -> str:
        return self._raw.get(name, "")

    def with_ring(self, drill: float, drawn: float, what: str, least: float) -> float:
        """The diameter of a pad or via: as drawn, or what the ring around its drill has to be when that is more.
        (EAGLE's help on design rules, "Restring")."""
        ring = _clamp(self.length(f"rlMin{what}", least), drill * self.number(f"rv{what}", 0.25),
                      self.length(f"rlMax{what}", 0.508))  # fmt: skip
        return round(max(drawn, drill + 2 * ring), 6)

    def frame(self, what: str, size: float, share: float, width: float) -> float:
        """How far the opening of the solder mask (Stop) or paste (Cream) is from the edge of the copper."""
        return round(_clamp(self.length(f"mlMin{what}Frame", width), size * self.number(f"mv{what}Frame", share),
                            self.length(f"mlMax{what}Frame", width)), 6)  # fmt: skip


# --------------------------------------------------------------------------- the board


class _Layers:
    """The file's layers under the model's names. Those that nothing was drawn on are listed when every board has
    them; of EAGLE's many others only what is used."""

    def __init__(self, board: XMLNode, table: Iterable[XMLNode], rules: _Rules, log: WarningLog) -> None:
        self._log = log
        self._names: dict[int, str] = {}
        active: list[int] = []
        for node in table:
            try:
                number = int(_number(node, "number"))
            except _InvalidError as exc:
                log.warn("invalid_layer", f"Line {node.line}: a layer has {exc}; skipped")
                continue
            self._names[number] = node.attrs.get("name", "")[:64]
            if _yes(node, "active", True):
                active.append(number)

        # "(1*2+15*16)", with "[2:" and ":15]" for blind vias: every number in it is a layer.
        stack = {n for d in re.findall(r"\d{1,2}", rules.text("layerSetup")) if TOP <= (n := int(d)) <= BOTTOM}
        stack = stack or {n for n in active if TOP <= n <= BOTTOM} or {TOP, BOTTOM}
        drawn: set[int] = set()
        for kind in ("wire", "polygon"):
            for node in board.within("signals", "signal", kind):
                if (raw := node.attrs.get("layer", "")).isdigit() and TOP <= int(raw[:4]) <= BOTTOM:
                    drawn.add(int(raw))
        for number in sorted(drawn - stack):
            log.warn("unlisted_layer", f"There are tracks or polygons on layer {self._called(number)}, which isn't in "
                                       "the board's layer setup")  # fmt: skip
        self.copper: dict[int, str] = {}
        inner = 0
        for number in sorted(stack | drawn):
            inner += TOP < number < BOTTOM
            self.copper[number] = {TOP: "F.Cu", BOTTOM: "B.Cu"}.get(number, f"In{inner}.Cu")

        self.used: dict[str, Layer] = {}
        for number in self.copper:
            self.name(number)
        for number, (name, *_) in _CANONICAL.items():
            if number in active:
                self.name(number)
                listed = self.used[name]
                if listed.index != number:
                    listed.user_name = f"{listed.user_name}, {self._called(number)}"[:64]

    def _called(self, number: int) -> str:
        return self._names.get(number) or f"Layer {number}"

    def name(self, number: int) -> str:
        """What the model calls a layer, which is then one of the design's."""
        if number in self.copper:
            name, kind = self.copper[number], LayerKind.COPPER
            side = {TOP: Side.TOP, BOTTOM: Side.BOTTOM}.get(number, Side.INNER)
        elif number in _CANONICAL:
            name, kind, side = _CANONICAL[number]
        else:
            name, kind, side = self._called(number), _OTHER.get(number, LayerKind.USER), Side.NONE
            if (known := self.used.get(name)) is not None and known.index != number:
                name = f"{name[:58]} ({number})"
        if name not in self.used:
            source = "signal" if kind == LayerKind.COPPER else None
            self.used[name] = Layer(
                index=number, name=name, kind=kind, side=side, source_type=source, user_name=self._called(number)
            )
        return name

    def of_smd(self, number: int) -> str:
        if number not in self.copper:
            self._log.warn("unlisted_layer", f"There are SMD pads on layer {self._called(number)}, which isn't in the "
                                             "board's layer setup")  # fmt: skip
            self.copper[number] = "F.Cu" if number == TOP else "B.Cu"
        return self.name(number)

    def listed(self) -> list[Layer]:
        """Copper from top to bottom, then the others by number."""
        return sorted(self.used.values(), key=lambda la: (la.kind != LayerKind.COPPER, la.index))


class _Reader(WarningLog):
    def __init__(self, drawing: XMLNode, board: XMLNode) -> None:
        super().__init__()
        self.board = board
        self.rules = _Rules(board.child("designrules"))
        if board.child("designrules") is None:
            self.warn("missing_rules", "No design rules in the file; the sizes of pads and vias are as in EAGLE's own")
        self.layers = _Layers(board, drawing.within("layers", "layer"), self.rules, self)
        self.variant = next(
            (v.attrs.get("name") for v in board.within("variantdefs", "variantdef") if v.attrs.get("current") == "yes"),
            None,
        )
        #: (library, its URN in EAGLE's cloud, package) -> the package
        self.packages: dict[tuple[str, str, str], XMLNode] = {}
        for library in board.within("libraries", "library"):
            for package in library.within("packages", "package"):
                key = (library.attrs.get("name", ""), library.attrs.get("urn", ""), package.attrs.get("name", ""))
                self.packages.setdefault(key, package)
        self.unread: Counter[str] = Counter()
        self.nets: list[Net] = []
        self.net_of: dict[tuple[str, str], str] = {}
        self.class_of: dict[str, str] = {}
        self.components: list[Component] = []
        self.tracks: list[Track] = []
        self.vias: list[Via] = []
        self.zones: list[Zone] = []
        self.graphics: list[Graphic] = []
        self.texts: list[Text] = []

    def read(self) -> None:
        for signal in self.board.within("signals", "signal"):
            self._signal(signal)
        for element in self.board.within("elements", "element"):
            self._try(element, self._element)
        holes = [h for h in self.board.within("plain") for h in h.children if h.tag == "hole"]
        self._holes(holes)
        for plain in self.board.within("plain"):
            for node in plain.children:
                if node.tag == "text":
                    self._try(node, self._text)
                elif node.tag != "hole":
                    self._draw(node, _BOARD, self.graphics, "")
        for part, pad in self.net_of:
            self.warn("unknown_pad", f"A signal goes to pad {pad[:40]} of {part[:40]}, which isn't on the board")
        self.not_shown(self.unread)

    def _try(self, node: XMLNode, make: Callable[[XMLNode], object]) -> None:
        try:
            make(node)
        except _InvalidError as exc:
            self.warn("invalid_object", f"Line {node.line}: a {node.tag} was skipped, {exc}")

    # ------------------------------------------------------------- signals
    def _signal(self, signal: XMLNode) -> None:
        net = signal.attrs.get("name") or None
        if net is None:
            self.warn("invalid_object", f"Line {signal.line}: a signal has no name; its copper is shown without a net")
        elif net not in self.class_of:  # a name is there once, in a file that EAGLE wrote
            self.nets.append(Net(code=len(self.nets) + 1, name=net))
            self.class_of[net] = signal.attrs.get("class", "0")
        for node in signal.children:
            if node.tag == "contactref":
                if net is not None:
                    self.net_of[node.attrs.get("element", ""), node.attrs.get("pad", "")] = net
            elif node.tag == "wire":
                self._try(node, lambda n: self._track(n, net))
            elif node.tag == "via":
                self._try(node, lambda n: self._via(n, net))
            elif node.tag == "polygon":
                self._try(node, lambda n: self._pour(n, net))
            else:
                self.warn("unsupported_object", f"Ignored unsupported object '{node.tag[:40]}' of a signal")

    def _track(self, node: XMLNode, net: str | None) -> None:
        number = _layer(node)
        if number == AIRWIRES:
            return
        if number not in self.layers.copper:
            raise _InvalidError(f"its layer {number} isn't copper")
        kind, points = self._line(node, _BOARD)
        a, b, mid = points[0], points[-1], points[1] if kind == "arc" else None
        self.tracks.append(
            Track(
                kind="arc" if mid else "segment",
                start=point(a),
                end=point(b),
                mid=point(mid) if mid else None,
                width=_number(node, "width"),
                layer=self.layers.name(number),
                net=net,
                length=round(geo.arc_length(a, mid, b) if mid else geo.distance(a, b), 6),
            )
        )

    def _via(self, node: XMLNode, net: str | None) -> None:
        drill = _number(node, "drill")
        ends = re.fullmatch(r"(\d{1,2})-(\d{1,2})", node.attrs.get("extent", ""))
        numbers = sorted({int(e) for e in ends.groups()}) if ends else []
        if len(numbers) != 2 or any(n not in self.layers.copper for n in numbers):
            raise _InvalidError(f"'extent' is '{node.attrs.get('extent', '')[:40]}'")
        if (shape := node.attrs.get("shape", "round")) != "round":
            self.warn("via_shape", f"A via is {shape[:40]}; it is shown and measured round")
        self.vias.append(
            Via(
                position=point(_BOARD.at(_number(node, "x"), _number(node, "y"))),
                diameter=self.rules.with_ring(drill, _number(node, "diameter", 0.0), "ViaOuter", 0.2032),
                drill=drill,
                layers=[self.layers.name(n) for n in numbers],
                net=net,
                via_type="through" if numbers == [min(self.layers.copper), max(self.layers.copper)] else "blind",
            )
        )

    def _pour(self, node: XMLNode, net: str | None) -> None:
        number = _layer(node)
        if number not in self.layers.copper:
            raise _InvalidError(f"its layer {number} isn't copper")
        if node.attrs.get("pour") == "cutout":
            self._keep_out(node, _BOARD, self.layers.copper[number], "cutout", pour_only=True)
            return
        ring, arcs = self._ring(node, _BOARD)
        isolate = _number(node, "isolate", 0.0)
        thermals = _yes(node, "thermals", True)
        self.zones.append(
            Zone(
                net=net,
                layers=[self.layers.name(number)],
                outline=[point(p) for p in ring],
                area=round(geo.polygon_area(ring), 6),
                filled=True,
                fills=None,  # EAGLE stores what to pour, not the copper
                priority=max(0, 7 - int(_number(node, "rank", 1.0))),
                clearance=isolate or None,
                min_thickness=_number(node, "width"),
                arcs=arcs,
                pad_connection="thermal" if thermals else "solid",
                thermal_gap=self.rules.length("slThermalIsolate") or None if thermals else None,
                islands="never" if _yes(node, "orphans", False) else "always",
                smoothing="none",
                hatched=node.attrs.get("pour") == "hatch",
            )
        )

    # ------------------------------------------------------------ elements
    def _element(self, node: XMLNode) -> None:
        name, library, package_name = (node.attrs.get(k, "") for k in ("name", "library", "package"))
        degrees, mirrored, _ = _rotation(node)
        place = _Place(_number(node, "x"), _number(node, "y"), degrees, mirrored)
        package = self.packages.get((library, node.attrs.get("library_urn", ""), package_name)) or next(
            (p for (lib, _, pkg), p in self.packages.items() if (lib, pkg) == (library, package_name)), None
        )
        if package is None:
            self.warn(
                "missing_package", f"{name[:64]}: package {package_name[:80]} isn't in the file, so it has no pads"
            )
        if not name:
            self.warn("missing_reference", f"A part with package '{package_name[:80]}' has no name")

        value, populate = node.attrs.get("value"), _yes(node, "populate", True)
        for v in node.within("variant"):
            if self.variant is not None and v.attrs.get("name") == self.variant:
                value, populate = v.attrs.get("value", value), _yes(v, "populate", populate)
        properties = {
            a.attrs["name"]: a.attrs["value"]
            for a in node.within("attribute")
            if a.attrs.get("name") not in {None, "", "NAME", "VALUE"} and a.attrs.get("value")
        }
        part = Component(
            reference=name,
            value=value or None,
            footprint=f"{library}:{package_name}" if library else package_name,
            layer="B.Cu" if mirrored else "F.Cu",
            side=Side.BOTTOM if mirrored else Side.TOP,
            position=point(place.at(0.0, 0.0)),
            rotation=place.turned(),
            properties=properties,
            locked=_yes(node, "locked", False),
        )
        for child in package.children if package is not None else ():
            if child.tag in {"pad", "smd", "hole"}:
                try:
                    part.pads.append(self._pad(child, place, name))
                except _InvalidError as exc:
                    self.warn("invalid_object", f"Line {child.line}: a {child.tag} of {name[:64]} was skipped, {exc}")
            elif child.tag not in {"description", "text"}:  # texts of parts aren't recorded
                self._draw(child, place, part.graphics, f"{name} ")
        kinds = {p.type for p in part.pads}
        if PadType.THROUGH_HOLE in kinds:
            part.attributes.append("through_hole")
        elif PadType.SMD in kinds:
            part.attributes.append("smd")
        if not populate:
            part.attributes.append("dnp")
        self.components.append(part)

    def _pad(self, node: XMLNode, place: _Place, element: str) -> Pad:
        if node.tag == "hole":
            return self._hole(node, place)
        at = point(place.at(_number(node, "x"), _number(node, "y")))
        name = node.attrs.get("name", "")
        net = self.net_of.pop((element, name), None)
        connection = None if _yes(node, "thermals", True) else "solid"
        turn, _, _ = _rotation(node)
        if node.tag == "smd":
            return self._smd(node, place).model_copy(
                update={"number": name, "position": at, "rotation": place.turned(turn), "net": net,
                        "zone_connection": connection}
            )  # fmt: skip

        drill = _number(node, "drill")
        d = self.rules.with_ring(drill, _number(node, "diameter", 0.0), "PadTop", 0.254)
        shape = node.attrs.get("shape", "round")
        if shape in {"round", "square", "octagon"}:  # the rules can set one shape for all of these
            ruled = self.rules.number("psBottom" if place.mirrored else "psTop", -1)
            if _yes(node, "first", False) and (first := self.rules.number("psFirst", -1)) >= 0:
                ruled = first
            shape = {0: "square", 1: "round", 2: "octagon"}.get(int(ruled), shape)
        length, offset = d, None
        if shape in {"long", "offset"}:
            rule = "psElongationLong" if shape == "long" else "psElongationOffset"
            length = round(d * (1 + self.rules.number(rule, 100) / 100), 6)
            if shape == "offset":  # the hole is in the middle of one end
                offset = point(((length - d) / 2, 0.0))
        elif shape not in {"round", "square", "octagon"}:
            raise _InvalidError(f"'shape' is '{shape[:40]}'")
        mask = _yes(node, "stop", True)
        return Pad(
            number=name,
            type=PadType.THROUGH_HOLE,
            shape={"round": "circle", "square": "rect", "octagon": "octagon"}.get(shape, "oval"),
            position=at,
            rotation=place.turned(turn),
            size=point((length, d)),
            layers=[*(self.layers.name(n) for n in self.layers.copper), *(["F.Mask", "B.Mask"] if mask else [])],
            net=net,
            drill=Drill(diameter=drill, offset=offset),
            solder_mask_margin=self.rules.frame("Stop", d, 1, 0.1016) if mask else None,
            zone_connection=connection,
        )

    def _smd(self, node: XMLNode, place: _Place) -> Pad:
        w, h = _number(node, "dx"), _number(node, "dy")
        small = min(w, h)
        if small <= 0:
            raise _InvalidError("it has no size")
        number = place.layer(_layer(node))
        if number not in {TOP, BOTTOM}:
            raise _InvalidError(f"its layer {number} isn't an outer one")
        least, most = self.rules.length("srMinRoundness"), self.rules.length("srMaxRoundness")
        radius = _clamp(least, small / 2 * self.rules.number("srRoundness", 0), most)
        ratio = min(0.5, max(_number(node, "roundness", 0.0) / 200, radius / small))
        side = "F" if number == TOP else "B"
        mask, paste = _yes(node, "stop", True), _yes(node, "cream", True)
        return Pad(
            number="",
            type=PadType.SMD,
            shape="roundrect" if ratio > 0 else "rect",
            position=point((0.0, 0.0)),
            size=point((w, h)),
            layers=[
                self.layers.of_smd(number),
                *([f"{side}.Paste"] if paste else []),
                *([f"{side}.Mask"] if mask else []),
            ],
            roundrect_ratio=round(ratio, 6) if ratio > 0 else None,
            solder_mask_margin=self.rules.frame("Stop", small, 1, 0.1016) if mask else None,
            solder_paste_margin=-self.rules.frame("Cream", small, 0, 0.0) or 0.0 if paste else None,
        )

    def _hole(self, node: XMLNode, place: _Place) -> Pad:
        drill = _number(node, "drill")
        if drill <= 0:
            raise _InvalidError("it has no size")
        return Pad(
            number="",
            type=PadType.NPTH,
            shape="circle",
            position=point(place.at(_number(node, "x"), _number(node, "y"))),
            size=point((drill, drill)),
            layers=[*(self.layers.name(n) for n in self.layers.copper), "F.Mask", "B.Mask"],
            drill=Drill(diameter=drill),
        )

    def _holes(self, nodes: list[XMLNode]) -> None:
        """Holes of the board itself. The model has holes only in parts, so each is one that nobody buys or places."""
        taken = {c.reference for c in self.components}
        number = made = 0
        for node in nodes:
            try:
                pad = self._hole(node, _BOARD)
            except _InvalidError as exc:
                self.warn("invalid_object", f"Line {node.line}: a hole was skipped, {exc}")
                continue
            number += 1
            while f"HOLE{number}" in taken:
                number += 1
            made += 1
            self.components.append(
                Component(
                    reference=f"HOLE{number}",
                    footprint="Hole",
                    layer="F.Cu",
                    side=Side.TOP,
                    position=pad.position,
                    attributes=["board_only", "exclude_from_bom", "exclude_from_pos_files"],
                    pads=[pad],
                )
            )
        if made == 1:
            self.warn("board_holes", f"1 hole that isn't in a part is listed as HOLE{number}")
        elif made:
            self.warn("board_holes", f"{made} holes that aren't in a part are listed as HOLE1, HOLE2 and so on")

    # ------------------------------------------------------------ drawings
    def _line(self, node: XMLNode, place: _Place) -> tuple[str, list[geo.Vec]]:
        a, b = (_number(node, "x1"), _number(node, "y1")), (_number(node, "x2"), _number(node, "y2"))
        if curve := _number(node, "curve", 0.0):
            return "arc", [place.at(*a), place.at(*_bulge(a, b, curve)), place.at(*b)]
        return "line", [place.at(*a), place.at(*b)]

    def _ring(self, node: XMLNode, place: _Place) -> tuple[list[geo.Vec], bool]:
        """The corners of a polygon, with its curved sides as short lines, and whether it has any."""
        corners = [((_number(v, "x"), _number(v, "y")), _number(v, "curve", 0.0)) for v in node.within("vertex")]
        if len(corners) < 3:
            raise _InvalidError("it has fewer than three corners")
        ring: list[geo.Vec] = []
        for (a, curve), (b, _) in zip(corners, [*corners[1:], corners[0]], strict=True):
            side = [place.at(*a), place.at(*b)]
            ring += geo.sample_arc(side[0], place.at(*_bulge(a, b, curve)), side[1])[:-1] if curve else side[:1]
        return ring, any(curve for _, curve in corners)

    @staticmethod
    def _corners(node: XMLNode, place: _Place) -> tuple[list[geo.Vec], bool]:
        """The corners of a rectangle, and whether its sides are still along the axes."""
        x1, y1, x2, y2 = (_number(node, k) for k in ("x1", "y1", "x2", "y2"))
        turn, mirrored, _ = _rotation(node)
        own = _Place((x1 + x2) / 2, (y1 + y2) / 2, turn, mirrored)
        w, h = (x2 - x1) / 2, (y2 - y1) / 2
        ring = []
        for p in ((-w, -h), (w, -h), (w, h), (-w, h)):
            x, y = own.at(*p)
            ring.append(place.at(x, -y))
        return ring, abs((turn + place.degrees + 45) % 90 - 45) < 1e-9

    def _keep_out(self, node: XMLNode, place: _Place, layer: str | None, name: str, *, pour_only: bool = False) -> None:
        """``layer`` is None for the areas where only vias aren't allowed."""
        holes: list[list[geo.Vec]] = []
        arcs = False
        if node.tag == "polygon":
            ring, arcs = self._ring(node, place)
        elif node.tag == "rectangle":
            ring, _ = self._corners(node, place)
        elif node.tag == "circle":
            centre = place.at(_number(node, "x"), _number(node, "y"))
            r, half = _number(node, "radius"), _number(node, "width") / 2
            ring, arcs = geo.sample_circle(centre, r + half), True
            if half and r > half:
                holes = [geo.sample_circle(centre, r - half)]
        else:
            self.unread[f"restrict {node.tag}"[:40]] += 1
            return
        if layer is None:
            rules = KeepoutRules(vias=False)
        elif pour_only:
            rules = KeepoutRules(copper_pour=False)
        else:
            rules = KeepoutRules(tracks=False, vias=False, pads=False, copper_pour=False)
        self.zones.append(
            Zone(
                layers=[layer] if layer else [self.layers.name(n) for n in self.layers.copper],
                outline=[point(p) for p in ring],
                area=round(geo.polygon_area(ring), 6),
                keepout=True,
                keepout_rules=rules,
                name=name,
                holes=[[point(p) for p in h] for h in holes],
                arcs=arcs,
                fills=[],
            )
        )

    def _draw(self, node: XMLNode, place: _Place, into: list[Graphic], owner: str) -> None:
        """A line, circle, rectangle or polygon that isn't copper of a signal, on the board or in a part."""
        if node.tag not in {"wire", "circle", "rectangle", "polygon"}:
            if node.tag in {"dimension", "frame"}:
                self.unread[node.tag] += 1
            else:
                self.warn("unsupported_object", f"Ignored unsupported object '{node.tag[:40]}'")
            return

        def make(n: XMLNode) -> None:
            number = place.layer(_layer(n))
            if number in {T_RESTRICT, B_RESTRICT}:
                on, name = (TOP, "tRestrict") if number == T_RESTRICT else (BOTTOM, "bRestrict")
                if on in self.layers.copper:
                    self._keep_out(n, place, self.layers.name(on), owner + name)
            elif number == V_RESTRICT:
                self._keep_out(n, place, None, f"{owner}vRestrict")
            elif n.tag == "polygon" and n.attrs.get("pour") == "cutout":
                if number in self.layers.copper:
                    self._keep_out(n, place, self.layers.name(number), f"{owner}cutout", pour_only=True)
            elif number not in {PADS, VIAS, AIRWIRES}:
                into.append(self._graphic(n, place, self.layers.name(number)))

        self._try(node, make)

    def _graphic(self, node: XMLNode, place: _Place, layer: str) -> Graphic:
        filled = arcs = False
        width = 0.0
        if node.tag == "wire":
            kind, points = self._line(node, place)
            width = _number(node, "width")
        elif node.tag == "circle":
            x, y, r = _number(node, "x"), _number(node, "y"), _number(node, "radius")
            kind, points, width = "circle", [place.at(x, y), place.at(x + r, y)], _number(node, "width")
            filled = width == 0  # EAGLE draws a circle without a line as a disc
        elif node.tag == "rectangle":
            points, upright = self._corners(node, place)
            kind, filled = "polygon", True
            if upright:
                kind, points = "rect", [points[0], points[2]]
        else:
            points, arcs = self._ring(node, place)
            kind, filled, width = "polygon", node.attrs.get("pour", "solid") == "solid", _number(node, "width")
        if layer == "Edge.Cuts":
            filled = False
        return Graphic(kind=kind, layer=layer, width=width, points=[point(p) for p in points], filled=filled, arcs=arcs)

    def _text(self, node: XMLNode) -> None:
        number = _layer(node)
        if number in {T_RESTRICT, B_RESTRICT, V_RESTRICT}:
            self.unread["restrict text"] += 1
            return
        degrees, mirrored, spin = _rotation(node)
        size, stroke = _number(node, "size"), None
        font = node.attrs.get("font", "proportional")
        if font == "vector":
            stroke = size * _number(node, "ratio", 8.0) / 100
        align, valign = _ALIGN.get(node.attrs.get("align", "bottom-left"), ("left", "bottom"))
        # A mirrored text runs the other way, and so does its angle.
        turn = angle(-degrees if mirrored else degrees)
        # Without spin EAGLE keeps a text readable from below or from the right: it turns it by half and lets it grow
        # the other way from the same point.
        if not spin and (90 <= turn < 270 if mirrored else 90 < turn <= 270):
            turn, align, valign = angle(turn - 180), _OPPOSITE[align], _OPPOSITE[valign]
        height = round(size - (stroke or 0.0), 6)  # EAGLE's size includes the pen
        self.texts.append(
            Text(
                text=node.text,
                layer=self.layers.name(number),
                position=point(_BOARD.at(_number(node, "x"), _number(node, "y"))),
                rotation=turn,
                width=height,
                height=height,
                thickness=round(stroke, 6) if stroke is not None else None,
                align=align,
                valign=valign,
                mirrored=mirrored,
                font=None if font == "vector" else font[:64],
            )
        )

    # --------------------------------------------------------------- rules
    def constraints(self) -> DesignConstraints:
        rules, found = self.rules, None
        if self.board.child("designrules") is not None:
            clearances = {v for name in _CLEARANCES if (v := rules.length(name)) > 0}
            if len(clearances) > 1:
                low, high = min(clearances), max(clearances)
                self.warn("clearance_matrix", f"The board's rules have different clearances between tracks, pads and "
                                              f"vias ({low:g} to {high:g} mm); VIA records the smallest")  # fmt: skip
            found = DesignRules(
                min_clearance=min(clearances, default=None),
                min_track_width=rules.length("msWidth") or None,
                min_via_annular_width=rules.length("rlMinViaOuter") or None,
                min_through_hole_diameter=rules.length("msDrill") or None,
                min_hole_to_hole=rules.length("mdDrill") or None,
                min_copper_edge_clearance=rules.length("mdCopperDimension") or None,
            )
        classes: list[NetClass] = []
        for node in self.board.within("classes", "class"):
            self._try(node, lambda n: classes.append(self._class(n)))
        return DesignConstraints(rules=found, net_classes=classes)

    def _class(self, node: XMLNode) -> NetClass:
        spacing = {c.attrs.get("class"): _number(c, "value", 0.0) for c in node.within("clearance")}
        name = node.attrs.get("name", "")
        if any(value for other, value in spacing.items() if other != "0"):
            self.warn("class_clearances", f"Net class {name[:64]} has its own clearances to other classes than the "
                                          "default one; VIA doesn't record those")  # fmt: skip
        return NetClass(
            name=name,
            clearance=spacing.get("0") or None,
            track_width=_number(node, "width", 0.0) or None,
            via_drill=_number(node, "drill", 0.0) or None,
            nets=[net for net, number in self.class_of.items() if number == node.attrs.get("number")],
        )

    def stackup(self) -> Stackup | None:
        """The thicknesses of a two-layer board. How the lists count the layers of a thicker one isn't documented."""
        copper, isolation = self.rules.lengths("mtCopper"), self.rules.lengths("mtIsolate")
        if list(self.layers.copper) != [TOP, BOTTOM] or not copper or not isolation:
            return None
        # The last of 16 values, or the second? It doesn't matter as long as they are the same.
        bottom = copper[-1] if copper[1:2] == copper[-1:] else None
        return Stackup(
            layers=[
                StackupLayer(name="F.Cu", type="copper", thickness=copper[0]),
                StackupLayer(name="Isolation", type="isolation", thickness=isolation[0]),
                StackupLayer(name="B.Cu", type="copper", thickness=bottom),
            ]
        )


class EagleAdapter(PCBAdapter):
    format_id = "eagle"
    display_name = "EAGLE board"
    extensions = (".brd",)
    y_axis = "up"

    def sniff(self, head: bytes) -> bool:
        if head.startswith(_BINARY):
            return True
        text = head.lstrip(b"\xef\xbb\xbf").lstrip()
        return text.startswith(b"<") and (b"<!DOCTYPE eagle" in text or b"<eagle" in text)

    def parse(self, data: bytes, filename: str | None = None) -> PCBDesign:
        if data.startswith(_BINARY):
            raise UnsupportedFormatError(
                "This board was saved by EAGLE 5 or older, in a format VIA can't read. Open it in EAGLE 6 or later or "
                "in Fusion, save it and upload it again."
            )
        try:
            root = parse_xml(data)
        except XMLParseError as exc:
            raise UnsupportedFormatError(f"Malformed EAGLE file: {exc}") from exc
        if root.tag != "eagle":
            raise UnsupportedFormatError("Not an EAGLE board: the file's top-level element is not 'eagle'")
        drawing = root.child("drawing")
        board = drawing.child("board") if drawing is not None else None
        if drawing is None or board is None:
            held = {"schematic": "a schematic", "library": "a library"}
            what = next((held[c.tag] for c in (drawing.children if drawing else ()) if c.tag in held), "no board")
            raise UnsupportedFormatError(f"This EAGLE file holds {what}. Upload the board, the file that ends in .brd.")

        reader = _Reader(drawing, board)
        reader.read()
        edges = [g for g in reader.graphics if g.layer == "Edge.Cuts"]
        edges += [g for c in reader.components for g in c.graphics if g.layer == "Edge.Cuts"]
        graphics = [g for g in reader.graphics if g.layer != "Edge.Cuts"]
        outline = outline_of(edges, reader, "the Dimension layer")
        constraints, stackup = reader.constraints(), reader.stackup()
        thicknesses = [la.thickness for la in stackup.layers] if stackup else [None]
        if None not in thicknesses:
            constraints.board_thickness = round(sum(t or 0.0 for t in thicknesses), 6)
        parts = (reader.components, reader.tracks, reader.vias, reader.zones)
        assign_ids(*parts, reader.graphics, reader.texts)
        layers = reader.layers.listed()
        stats, net_stats = design_stats(layers, reader.nets, *parts, outline, constraints.board_thickness)
        reader.finish_warnings()
        return PCBDesign(
            source=SourceInfo(
                format=self.format_id,
                format_version=(root.attrs.get("version") or None),
                filename=filename,
                sha256=hashlib.sha256(data).hexdigest(),
                size_bytes=len(data),
                y_axis=self.y_axis,
            ),
            layers=layers,
            nets=reader.nets,
            components=reader.components,
            tracks=reader.tracks,
            vias=reader.vias,
            zones=reader.zones,
            graphics=graphics,
            texts=reader.texts,
            outline=outline,
            stackup=stackup,
            constraints=constraints,
            bbox=outline.bbox or content_bbox(reader.components, reader.tracks, reader.vias, graphics),
            stats=stats,
            net_stats=net_stats,
            warnings=reader.warnings,
        )
