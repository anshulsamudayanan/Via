"""KiCad ``.kicad_pcb`` adapter.

Supports the S-expression board format written by KiCad 5 through 9
(file versions ``20171130`` .. ``2025xxxx``). Older files are attempted with a
warning; anything that is not a ``kicad_pcb`` S-expression is rejected.

What is extracted (and only this — see docs/ENGINEERING.md):
layers, nets, footprints (reference, value, position, rotation, side,
attributes, properties, pads, graphics), tracks (segments + arcs), vias,
zones, board graphics and texts, Edge.Cuts outline, board thickness, a few setup
rules and legacy in-file net classes.

Not extracted: texts of footprints, 3D models, groups, the ``.kicad_pro`` design
rules; dimensions, images, text boxes, tables and bezier curves (reported as
warnings).
"""

from __future__ import annotations

import hashlib
import re
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from typing import TypeVar

from via_pcb import geometry as geo
from via_pcb.adapters.base import PCBAdapter, UnsupportedFormatError
from via_pcb.drawing_edit import v5_filled
from via_pcb.models import (
    BoardOutline,
    BoundingBox,
    Component,
    DesignConstraints,
    Drill,
    Graphic,
    KeepoutRules,
    Layer,
    LayerKind,
    Net,
    NetClass,
    Pad,
    PadType,
    ParseWarning,
    PCBDesign,
    Point,
    Side,
    SourceInfo,
    Stackup,
    StackupLayer,
    Text,
    Track,
    Via,
    Zone,
    ZoneFill,
)
from via_pcb.outline import board_outline, bounding_box
from via_pcb.parser import SExpr, SExprParseError, Symbol, parse_sexpr
from via_pcb.stats import design_stats
from via_pcb.track_edit import is_locked

_T = TypeVar("_T")

MIN_TESTED_VERSION = 20171130  # KiCad 5.0
MAX_TESTED_VERSION = 20250324  # KiCad 9.0

_PAD_TYPES = {
    "smd": PadType.SMD,
    "thru_hole": PadType.THROUGH_HOLE,
    "np_thru_hole": PadType.NPTH,
    "connect": PadType.CONNECT,
}

# Nodes we knowingly skip without warning (no electrical/geometric meaning for Stage 1).
_IGNORED_TOP = {
    "version",
    "host",
    "generator",
    "generator_version",
    "general",
    "paper",
    "page",
    "title_block",
    "layers",
    "setup",
    "net",
    "net_class",
    "group",
    "embedded_fonts",
    "embedded_files",
    "property",
    "generated",
    "footprint",
    "module",
    "segment",
    "arc",
    "via",
    "zone",
    "gr_line",
    "gr_arc",
    "gr_circle",
    "gr_rect",
    "gr_poly",
    "gr_curve",
    "gr_bbox",
    "gr_text",
}

#: Objects that stay in the file as they are but that the model doesn't hold, and what a designer calls them.
_NOT_SHOWN = {
    "dimension": "dimension",
    "image": "image",
    "gr_text_box": "text box",
    "table": "table",
    "target": "alignment target",
}

_NUM_RE = re.compile(r"^-?\d+$")

_COPPER_TYPES = {"signal", "power", "mixed", "jumper"}


def _layer_kind(name: str) -> tuple[LayerKind, Side]:
    side = Side.NONE
    if name.startswith("F."):
        side = Side.TOP
    elif name.startswith("B."):
        side = Side.BOTTOM
    elif name.startswith("In") and name.endswith(".Cu"):
        side = Side.INNER
    suffix = name.split(".", 1)[1] if "." in name else name
    table = {
        "Cu": LayerKind.COPPER,
        "SilkS": LayerKind.SILKSCREEN,
        "Silkscreen": LayerKind.SILKSCREEN,
        "Mask": LayerKind.SOLDER_MASK,
        "Paste": LayerKind.SOLDER_PASTE,
        "Adhes": LayerKind.ADHESIVE,
        "Adhesive": LayerKind.ADHESIVE,
        "Fab": LayerKind.FABRICATION,
        "CrtYd": LayerKind.COURTYARD,
        "Courtyard": LayerKind.COURTYARD,
        "Cuts": LayerKind.EDGE,
    }
    if name == "Margin":
        return LayerKind.MARGIN, side
    if name in {"Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User"}:
        return LayerKind.DOCUMENTATION, side
    return table.get(suffix, LayerKind.USER), side


def _xy(node: SExpr | None) -> geo.Vec | None:
    if node is None:
        return None
    nums = []
    for a in node.atoms():
        try:
            nums.append(float(a))
        except ValueError:
            continue
        if len(nums) == 2:
            return (nums[0], nums[1])
    return None


def _pt(v: geo.Vec) -> Point:
    return Point(x=round(v[0], 6), y=round(v[1], 6))


def _stroke_width(node: SExpr) -> float:
    stroke = node.child("stroke")
    if stroke is not None:
        w = stroke.number("width")
        if w is not None:
            return w
    return node.number("width", default=0.0) or 0.0


def _is_filled(node: SExpr, shape: str, layer: str, width: float) -> bool:
    fill = node.child("fill")
    if fill is not None:
        return fill.atoms()[:1] in (["solid"], ["yes"], ["true"])
    # KiCad 5 doesn't say, and later versions read a rectangle or circle without a line as a filled one.
    return v5_filled(shape, layer) or (width == 0 and shape in {"rect", "circle"})


class _Context:
    """Per-parse mutable state."""

    def __init__(self) -> None:
        self.net_by_code: dict[int, str] = {}
        self.layers: list[Layer] = []
        self.warnings: list[ParseWarning] = []
        self._warned: dict[str, int] = defaultdict(int)

    def warn(self, code: str, message: str) -> None:
        # Collapse repeated warnings so a broken file cannot produce megabytes of them.
        self._warned[code] += 1
        if self._warned[code] <= 5:
            self.warnings.append(ParseWarning(code=code, message=message))

    def finish_warnings(self) -> None:
        for code, count in self._warned.items():
            if count > 5:
                self.warnings.append(ParseWarning(code=code, message=f"{count - 5} more '{code}' warnings suppressed"))

    def layer_side(self, name: str) -> Side:
        for layer in self.layers:
            if layer.name == name:
                return layer.side
        return _layer_kind(name)[1]

    @property
    def copper_layers(self) -> list[str]:
        return [layer.name for layer in self.layers if layer.kind == LayerKind.COPPER]

    def resolve_net(self, node: SExpr) -> str | None:
        net = node.child("net")
        if net is None:
            name = node.atom("net_name")
            return name or None
        atoms = net.atoms()
        if not atoms:
            return None
        if len(atoms) >= 2:
            return atoms[1] or None
        token = atoms[0]
        if _NUM_RE.match(token):
            code = int(token)
            if code == 0:
                return None
            if code not in self.net_by_code:
                self.warn("unknown_net", f"Reference to undeclared net code {code}")
                return None
            return self.net_by_code[code]
        return token or None

    def expand_layers(self, names: Iterable[str]) -> list[str]:
        known = [layer.name for layer in self.layers]
        out: list[str] = []
        for name in names:
            if name == "*.Cu":
                out.extend(self.copper_layers)
            elif name.startswith("*."):
                suffix = name[1:]
                out.extend(n for n in known if n.endswith(suffix) and n[:2] in {"F.", "B."})
            elif name.startswith("F&B."):
                suffix = name[3:]
                out.extend([f"F{suffix}", f"B{suffix}"])
            else:
                out.append(name)
        return list(dict.fromkeys(out))  # de-duplicate, keep order


class KiCadAdapter(PCBAdapter):
    format_id = "kicad"
    display_name = "KiCad PCB"
    extensions = (".kicad_pcb",)

    def sniff(self, head: bytes) -> bool:
        text = head.lstrip(b"\xef\xbb\xbf").lstrip()
        return text.startswith(b"(kicad_pcb")

    # ------------------------------------------------------------------ parse
    def parse(self, data: bytes, filename: str | None = None) -> PCBDesign:
        if not self.sniff(data[:4096]):
            raise UnsupportedFormatError("Not a KiCad PCB file: expected the file to start with '(kicad_pcb'")
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise UnsupportedFormatError(f"File is not valid UTF-8 text: {exc.reason} at byte {exc.start}") from exc
        try:
            root = parse_sexpr(text)
        except SExprParseError as exc:
            raise UnsupportedFormatError(f"Malformed KiCad file: {exc}") from exc
        return self.from_tree(root, data, filename)

    def from_tree(
        self, root: SExpr, data: bytes, filename: str | None = None, nodes: dict[str, SExpr] | None = None
    ) -> PCBDesign:
        """Build the design from an already parsed tree of ``data`` (lets the patcher parse only once).

        ``nodes`` is filled with every object's id and the node of the tree it was read from."""
        if root.name != "kicad_pcb":
            raise UnsupportedFormatError("Not a KiCad PCB file: top-level node is not 'kicad_pcb'")

        ctx = _Context()
        source = self._source_info(root, data, filename, ctx)
        ctx.layers = self._layers(root, ctx)
        nets = self._nets(root, ctx)

        sources: list[SExpr] = []  # of the objects read, in the order in which they get their ids

        def read(names: set[str], make: Callable[[SExpr], _T | None]) -> list[_T]:
            made = []
            for node in root.children():
                if node.name in names and (obj := make(node)) is not None:
                    made.append(obj)
                    sources.append(node)
            return made

        components = read({"footprint", "module"}, lambda n: self._component(n, ctx))
        tracks = read({"segment", "arc"}, lambda n: self._track(n, ctx))
        constraints = self._constraints(root)
        vias = read({"via"}, lambda n: self._via(n, ctx, constraints, root))
        zones = read({"zone"}, lambda n: self._zone(n, ctx))
        board_graphics = read(_DRAWINGS, lambda n: self._graphic(n, ctx, origin=None))
        texts = read({"gr_text"}, lambda n: self._text(n, ctx))
        self._report_unread(root, ctx)

        outline_graphics = [g for g in board_graphics if g.layer == "Edge.Cuts"]
        outline_graphics += [g for c in components for g in c.graphics if g.layer == "Edge.Cuts"]
        other_graphics = [g for g in board_graphics if g.layer != "Edge.Cuts"]
        outline = self._outline(outline_graphics, ctx)

        stackup = self._stackup(root, ctx)
        assign_ids(components, tracks, vias, zones, board_graphics, texts)
        if nodes is not None:
            ids = [o.id for group in (components, tracks, vias, zones, board_graphics, texts) for o in group]
            nodes.update((i or "", n) for i, n in zip(ids, sources, strict=True))
        bbox = outline.bbox or self._content_bbox(components, tracks, vias, other_graphics)
        stats, net_stats = design_stats(
            ctx.layers, nets, components, tracks, vias, zones, outline, constraints.board_thickness
        )
        ctx.finish_warnings()

        title_block = root.child("title_block")
        return PCBDesign(
            source=source,
            title=(title_block.atom("title") or None) if title_block is not None else None,
            layers=ctx.layers,
            nets=nets,
            components=components,
            tracks=tracks,
            vias=vias,
            zones=zones,
            graphics=other_graphics,
            texts=texts,
            outline=outline,
            stackup=stackup,
            constraints=constraints,
            bbox=bbox,
            stats=stats,
            net_stats=net_stats,
            warnings=ctx.warnings,
        )

    # --------------------------------------------------------------- sections
    @staticmethod
    def _report_unread(root: SExpr, ctx: _Context) -> None:
        """Nothing is left out silently: name what the file has beyond what the model holds."""
        unread: Counter[str] = Counter()
        for node in root.children():
            if node.name in _NOT_SHOWN:
                unread[_NOT_SHOWN[node.name]] += 1
            elif node.name not in _IGNORED_TOP:
                ctx.warn("unsupported_object", f"Ignored unsupported top-level object '{node.name}'")
        if unread:
            names = [f"{n} {what}{'' if n == 1 else 'es' if what.endswith('x') else 's'}" for what, n in unread.items()]
            listed = " and ".join(filter(None, [", ".join(names[:-1]), names[-1]]))
            stay, are = ("stays", "isn't") if sum(unread.values()) == 1 else ("stay", "aren't")
            ctx.warn("not_shown", f"{listed} {stay} in the file but {are} shown")

    def _source_info(self, root: SExpr, data: bytes, filename: str | None, ctx: _Context) -> SourceInfo:
        version = root.atom("version")
        if version is None:
            ctx.warn("missing_version", "File has no (version ...) header")
        elif version.isdigit():
            v = int(version)
            if v < MIN_TESTED_VERSION:
                ctx.warn("old_version", f"File version {v} predates KiCad 5; results may be incomplete")
            elif v > MAX_TESTED_VERSION:
                ctx.warn("new_version", f"File version {v} is newer than the latest tested ({MAX_TESTED_VERSION})")
        return SourceInfo(
            format=self.format_id,
            format_version=version,
            # KiCad 5 writes (host pcbnew 5.1.12) instead of generator/generator_version.
            generator=root.atom("generator") or root.atom("host"),
            generator_version=root.atom("generator_version") or root.atom("host", 1),
            filename=filename,
            sha256=hashlib.sha256(data).hexdigest(),
            size_bytes=len(data),
        )

    def _layers(self, root: SExpr, ctx: _Context) -> list[Layer]:
        node = root.child("layers")
        layers: list[Layer] = []
        if node is None:
            ctx.warn("missing_layers", "No layer table; assuming a two-layer board")
            for idx, name in ((0, "F.Cu"), (31, "B.Cu"), (44, "Edge.Cuts")):
                kind, side = _layer_kind(name)
                layers.append(Layer(index=idx, name=name, kind=kind, side=side))
            return layers
        for entry in node.args:
            if not isinstance(entry, SExpr) or len(entry) < 2:
                continue
            atoms = [a for a in entry if not isinstance(a, SExpr)]
            try:
                index = int(atoms[0])
            except ValueError:
                continue
            name = atoms[1]
            source_type = atoms[2] if len(atoms) > 2 else None
            kind, side = _layer_kind(name)
            if source_type in _COPPER_TYPES and kind != LayerKind.COPPER:
                # Legacy (KiCad <= 5) boards may rename copper layers, e.g. "top_layer".
                # Their ordinals are fixed there: 0 = front, 31 = back, 1..30 = inner.
                kind = LayerKind.COPPER
                side = Side.TOP if index == 0 else Side.BOTTOM if index == 31 else Side.INNER
            layers.append(
                Layer(
                    index=index,
                    name=name,
                    kind=kind,
                    side=side,
                    source_type=source_type,
                    user_name=atoms[3] if len(atoms) > 3 else None,
                )
            )
        return layers

    def _nets(self, root: SExpr, ctx: _Context) -> list[Net]:
        nets: list[Net] = []
        for node in root.children("net"):
            atoms = node.atoms()
            if len(atoms) < 2 or not _NUM_RE.match(atoms[0]):
                continue
            code, name = int(atoms[0]), atoms[1]
            ctx.net_by_code[code] = name
            if code != 0 and name:
                nets.append(Net(code=code, name=name))
        if not ctx.net_by_code:
            # KiCad 10+ may drop the net table; collect names from pads/tracks later.
            names: dict[str, None] = {}
            for fp in root.children():
                if fp.name in {"footprint", "module"}:
                    for pad in fp.children("pad"):
                        n = ctx.resolve_net(pad)
                        if n:
                            names[n] = None
            nets = [Net(code=i + 1, name=n) for i, n in enumerate(names)]
        return nets

    def _component(self, node: SExpr, ctx: _Context) -> Component:
        atoms = node.atoms()
        footprint = next((a for a in atoms if a not in {"locked", "placed"}), "") or ""
        at = node.numbers("at")
        origin: geo.Vec = (at[0], at[1]) if len(at) >= 2 else (0.0, 0.0)
        rotation = _angle(at[2]) if len(at) >= 3 else 0.0
        layer = node.atom("layer") or "F.Cu"
        side = ctx.layer_side(layer)
        if side not in (Side.TOP, Side.BOTTOM):
            ctx.warn("footprint_side", f"Footprint on non-outer layer '{layer}' treated as top side")
            side = Side.TOP

        properties: dict[str, str] = {}
        for prop in node.children("property"):
            pa = prop.atoms()
            if len(pa) >= 2 and pa[1]:
                properties[pa[0]] = pa[1]
        for text in node.children("fp_text"):
            ta = text.atoms()
            if len(ta) >= 2 and ta[0] in {"reference", "value"}:
                properties.setdefault(ta[0].capitalize(), ta[1])

        attr = node.child("attr")
        attributes = [str(a) for a in attr.atoms()] if attr is not None else []

        pads = [self._pad(p, origin, rotation, ctx) for p in node.children("pad")]
        graphics = [
            g
            for child in node.children()
            if child.name
            and child.name.startswith("fp_")
            and (g := self._graphic(child, ctx, origin=(origin, rotation))) is not None
        ]
        reference = properties.get("Reference", "")
        if not reference:
            ctx.warn("missing_reference", f"Footprint '{footprint}' has no reference designator")
        return Component(
            reference=reference,
            value=properties.get("Value"),
            footprint=footprint,
            layer=layer,
            side=side,
            position=_pt(origin),
            rotation=rotation,
            attributes=attributes,
            properties={k: v for k, v in properties.items() if k not in {"Reference", "Value"}},
            pads=pads,
            graphics=graphics,
            uuid=_uuid(node),
            locked=is_locked(node),
        )

    def _pad(self, node: SExpr, origin: geo.Vec, fp_rot: float, ctx: _Context) -> Pad:
        atoms = node.atoms()
        number = atoms[0] if atoms else ""
        raw_type = atoms[1] if len(atoms) > 1 else "smd"
        shape = atoms[2] if len(atoms) > 2 else "rect"
        pad_type = _PAD_TYPES.get(raw_type)
        if pad_type is None:
            ctx.warn("unknown_pad_type", f"Unknown pad type '{raw_type}', treated as SMD")
            pad_type = PadType.SMD
        at = node.numbers("at")
        local = (at[0], at[1]) if len(at) >= 2 else (0.0, 0.0)
        # The stored pad angle is absolute: footprint rotation + the pad's own rotation.
        # KiCad omits it when the absolute angle is 0, so a missing angle means 0, not
        # the footprint angle. Verified against KiCad 5.1-9.0 demo boards: see
        # docs/ENGINEERING.md "Pad angle investigation".
        rotation = _angle(at[2]) if len(at) >= 3 else 0.0
        size = node.numbers("size")
        drill = None
        drill_node = node.child("drill")
        if drill_node is not None:
            nums = [float(a) for a in drill_node.atoms() if _is_number(a)]
            offset = _xy(drill_node.child("offset"))
            if nums:
                drill = Drill(
                    diameter=nums[0],
                    slot_length=nums[1] if drill_node.has_atom("oval") and len(nums) > 1 else None,
                    offset=_pt(offset) if offset and offset != (0.0, 0.0) else None,
                )
        layers_node = node.child("layers")
        layers = ctx.expand_layers(layers_node.atoms()) if layers_node is not None else []
        return Pad(
            number=number,
            type=pad_type,
            shape=shape,
            position=_pt(geo.to_board(local, origin, fp_rot)),
            rotation=rotation,
            size=Point(x=size[0] if size else 0.0, y=size[1] if len(size) > 1 else (size[0] if size else 0.0)),
            layers=layers,
            net=ctx.resolve_net(node),
            drill=drill,
            uuid=_uuid(node),
            roundrect_ratio=node.number("roundrect_rratio"),
            clearance=node.number("clearance"),
            solder_mask_margin=node.number("solder_mask_margin"),
            solder_paste_margin=node.number("solder_paste_margin"),
            solder_paste_ratio=node.number("solder_paste_margin_ratio", default=node.number("solder_paste_ratio")),
            zone_connection=_ZONE_CONNECT.get(str(zc)) if (zc := node.atom("zone_connect")) is not None else None,
        )

    def _graphic(
        self,
        node: SExpr,
        ctx: _Context,
        origin: tuple[geo.Vec, float] | None,
    ) -> Graphic | None:
        kind = node.name.split("_", 1)[1] if node.name else ""
        layer = node.atom("layer") or _copper_of(node, ctx)
        if not layer:
            return None

        def tf(p: geo.Vec) -> geo.Vec:
            return geo.to_board(p, origin[0], origin[1]) if origin else p

        width = _stroke_width(node)
        start, end = _xy(node.child("start")), _xy(node.child("end"))
        pts: list[geo.Vec]
        if kind == "line" and start and end:
            out_kind, pts = "line", [start, end]
        elif kind == "arc" and start and end:
            mid = _xy(node.child("mid"))
            if mid is None:  # legacy: start=centre, end=arc start, angle=sweep
                angle = node.number("angle", default=0.0) or 0.0
                mid, arc_end = geo.arc_mid_from_center(end, start, angle)
                pts = [end, mid, arc_end]
            else:
                pts = [start, mid, end]
            out_kind = "arc"
        elif kind == "circle":
            center = _xy(node.child("center")) or start
            if center is None or end is None:
                return None
            out_kind, pts = "circle", [center, end]
        elif kind == "rect" and start and end:
            out_kind, pts = "rect", [start, end]
        elif kind == "poly":
            pts = _poly_points(node.child("pts"))
            if len(pts) < 2:
                return None
            out_kind = "polygon"
        elif kind == "curve":
            ctx.warn("unsupported_curve", f"Bezier curve on layer {layer} is not supported and was skipped")
            return None
        else:
            return None

        if out_kind == "rect" and origin and origin[1]:
            # A rotated footprint rectangle is no longer axis-aligned: emit a polygon.
            (x1, y1), (x2, y2) = pts
            pts = [tf(p) for p in ((x1, y1), (x2, y1), (x2, y2), (x1, y2))]
            out_kind = "polygon"
        else:
            pts = [tf(p) for p in pts]
        filled = _is_filled(node, out_kind, layer, width)
        g = Graphic(kind=out_kind, layer=layer, width=width, points=[_pt(p) for p in pts], filled=filled)
        if origin is None:  # KiCad connects drawings of the board, not of parts
            g.net, g.uuid, g.locked = ctx.resolve_net(node), _uuid(node), is_locked(node)
        g.arcs = has_arcs(node.child("pts"))
        return g

    def _text(self, node: SExpr, ctx: _Context) -> Text | None:
        words = [a for a in node.atoms() if not isinstance(a, Symbol) or a != "locked"]
        at, layer = _xy(node.child("at")), node.atom("layer")
        if not words or at is None or layer is None:
            ctx.warn("invalid_text", "Text without a position or a layer skipped")
            return None
        effects = node.child("effects")
        font = effects.child("font") if effects is not None else None
        justify = effects.child("justify") if effects is not None else None
        sides = justify.atoms() if justify is not None else []
        size = font.numbers("size") if font is not None else []
        angle = node.number("at", 2)

        def on(name: str) -> bool:  # KiCad 5 to 7: a bare word; 8 and later: (bold yes)
            return font is not None and (font.has_atom(name) or font.atom(name) == "yes")

        return Text(
            text=words[0],
            layer=layer,
            position=_pt(at),
            rotation=_angle(angle) if angle is not None else 0.0,
            height=size[0] if len(size) > 1 else _TEXT_SIZE,
            width=size[1] if len(size) > 1 else _TEXT_SIZE,
            thickness=font.number("thickness") if font is not None else None,
            bold=on("bold"),
            italic=on("italic"),
            align=next((a for a in sides if a in {"left", "right"}), "center"),
            valign=next((a for a in sides if a in {"top", "bottom"}), "center"),
            mirrored="mirror" in sides,
            font=font.atom("face") if font is not None else None,
            uuid=_uuid(node),
            locked=is_locked(node),
        )

    def _track(self, node: SExpr, ctx: _Context) -> Track | None:
        start, end = _xy(node.child("start")), _xy(node.child("end"))
        if start is None or end is None:
            ctx.warn("invalid_track", "Track without start/end point skipped")
            return None
        mid = _xy(node.child("mid")) if node.name == "arc" else None
        length = geo.arc_length(start, mid, end) if mid else geo.distance(start, end)
        return Track(
            kind="arc" if mid else "segment",
            start=_pt(start),
            end=_pt(end),
            mid=_pt(mid) if mid else None,
            width=node.number("width", default=0.0) or 0.0,
            layer=node.atom("layer") or _copper_of(node, ctx),
            net=ctx.resolve_net(node),
            length=round(length, 6),
            uuid=_uuid(node),
            locked=is_locked(node),
        )

    def _via(self, node: SExpr, ctx: _Context, constraints: DesignConstraints, root: SExpr) -> Via:
        at = _xy(node.child("at")) or (0.0, 0.0)
        via_type = "through"
        if node.has_atom("blind"):
            via_type = "blind"
        elif node.has_atom("micro"):
            via_type = "micro"
        layers_node = node.child("layers")
        layers = ctx.expand_layers(layers_node.atoms()) if layers_node is not None else ["F.Cu", "B.Cu"]
        net = ctx.resolve_net(node)
        drill = node.number("drill")
        if drill is None:
            # KiCad 5 omits the drill when a via uses its net class's default (KiCad 6+ always writes it).
            drill = _default_via_drill(net, constraints, root)
            if drill is None:
                ctx.warn("via_drill_unknown", "Via without a drill size and no net-class default; drill recorded as 0")
            else:
                ctx.warn("via_default_drill", f"Via drill not stored; using the net class default {drill:g} mm")
        return Via(
            position=_pt(at),
            diameter=node.number("size", default=0.0) or 0.0,
            drill=drill or 0.0,
            layers=layers,
            net=net,
            via_type=via_type,
            uuid=_uuid(node),
            locked=is_locked(node),
        )

    def _zone(self, node: SExpr, ctx: _Context) -> Zone | None:
        rings = [p.child("pts") for p in node.children("polygon")]
        outline = _poly_points(rings[0]) if rings else []
        if len(outline) < 3:
            ctx.warn("invalid_zone", "Zone without a valid outline polygon skipped")
            return None
        layers_node = node.child("layers")
        if layers_node is not None:
            layers = ctx.expand_layers(layers_node.atoms())
        else:
            layer = node.atom("layer")
            layers = [layer] if layer else []
        net_name = node.atom("net_name") or None
        keepout_node = node.child("keepout")
        keepout_rules = None
        if keepout_node is not None:
            keepout_rules = KeepoutRules(
                **{
                    field: _allowed(keepout_node.atom(token))
                    for field, token in (
                        ("tracks", "tracks"),
                        ("vias", "vias"),
                        ("pads", "pads"),
                        ("copper_pour", "copperpour"),
                        ("footprints", "footprints"),
                    )
                }
            )
        connect = node.child("connect_pads")
        priority = node.number("priority")
        # KiCad 5 draws the edge of a fill with a pen as wide as the zone's minimum thickness.
        stroke = 0.0 if node.atom("filled_areas_thickness") == "no" else node.number("min_thickness") or 0.0
        islands = ((n, _poly_points(n.child("pts"))) for n in node.children("filled_polygon"))
        zone = Zone(
            net=net_name or ctx.resolve_net(node),
            layers=layers,
            outline=[_pt(p) for p in outline],
            area=round(geo.polygon_area(outline), 6),
            filled=node.child("filled_polygon") is not None,
            keepout=keepout_node is not None,
            name=node.atom("name"),
            uuid=_uuid(node),
            keepout_rules=keepout_rules,
            priority=int(priority) if priority is not None else None,
            clearance=connect.number("clearance") if connect is not None else None,
            min_thickness=node.number("min_thickness"),
            fills=[
                ZoneFill.of(n.atom("layer") or layers[0], pts, stroke) for n, pts in islands if layers and len(pts) > 2
            ],
            holes=[[_pt(p) for p in pts] for ring in rings[1:] if len(pts := _poly_points(ring)) > 2],
            arcs=any(has_arcs(ring) for ring in rings),
            locked=is_locked(node),
        )
        if keepout_node is None:  # how the copper is made; a keep-out area has none
            joined = next((a for a in connect.atoms() if a in _PAD_CONNECTION), "") if connect is not None else ""
            fill = node.child("fill") or SExpr()
            zone.pad_connection = _PAD_CONNECTION.get(joined, "thermal")
            zone.thermal_gap, zone.thermal_bridge = fill.number("thermal_gap"), fill.number("thermal_bridge_width")
            zone.islands = _ISLANDS.get(fill.atom("island_removal_mode") or "0", "always")
            zone.island_area = fill.number("island_area_min")
            zone.smoothing, zone.smoothing_radius = fill.atom("smoothing") or "none", fill.number("radius")
            zone.hatched = fill.atom("mode") == "hatch"
        return zone

    def _outline(self, graphics: list[Graphic], ctx: _Context) -> BoardOutline:
        outline, open_chains = board_outline(graphics)
        if not graphics:
            ctx.warn("missing_outline", "No board outline found on Edge.Cuts")
        elif not outline.closed:
            ctx.warn("open_outline", f"Board outline is not closed ({open_chains} open chain(s)); area not computed")
        return outline

    def _stackup(self, root: SExpr, ctx: _Context) -> Stackup | None:
        setup = root.child("setup")
        node = setup.child("stackup") if setup is not None else None
        if node is None:
            return None
        layers: list[StackupLayer] = []
        for entry in node.children("layer"):
            atoms = entry.atoms()
            if not atoms:
                continue
            if entry.has_atom("addsublayer"):
                ctx.warn(
                    "stackup_sublayers",
                    f"Stackup layer '{atoms[0]}' has dielectric sub-layers; only the first is recorded",
                )
            layers.append(
                StackupLayer(
                    name=atoms[0],
                    type=entry.atom("type") or "",
                    thickness=entry.number("thickness"),
                    material=entry.atom("material"),
                    epsilon_r=entry.number("epsilon_r"),
                    loss_tangent=entry.number("loss_tangent"),
                )
            )
        constraints = node.atom("dielectric_constraints")
        return Stackup(
            layers=layers,
            copper_finish=node.atom("copper_finish"),
            dielectric_constraints=None if constraints is None else constraints == "yes",
        )

    def _constraints(self, root: SExpr) -> DesignConstraints:
        general = root.child("general")
        setup = root.child("setup")
        net_classes: list[NetClass] = []
        for nc in root.children("net_class"):
            atoms = nc.atoms()
            if not atoms:
                continue
            net_classes.append(
                NetClass(
                    name=atoms[0],
                    clearance=nc.number("clearance"),
                    track_width=nc.number("trace_width"),
                    via_diameter=nc.number("via_dia"),
                    via_drill=nc.number("via_drill"),
                    nets=[a for n in nc.children("add_net") for a in n.atoms()[:1]],
                )
            )
        return DesignConstraints(
            board_thickness=general.number("thickness") if general is not None else None,
            pad_to_mask_clearance=setup.number("pad_to_mask_clearance") if setup is not None else None,
            solder_mask_min_width=setup.number("solder_mask_min_width") if setup is not None else None,
            pad_to_paste_clearance=setup.number("pad_to_paste_clearance") if setup is not None else None,
            net_classes=net_classes,
        )

    def _content_bbox(self, components, tracks, vias, graphics) -> BoundingBox | None:
        bbox = geo.BBox()
        for c in components:
            bbox.add((c.position.x, c.position.y))
            for p in c.pads:
                bbox.add((p.position.x, p.position.y), max(p.size.x, p.size.y) / 2)
        for t in tracks:
            bbox.extend([(t.start.x, t.start.y), (t.end.x, t.end.y)], t.width / 2)
        for v in vias:
            bbox.add((v.position.x, v.position.y), v.diameter / 2)
        for g in graphics:
            bbox.extend((p.x, p.y) for p in g.points)
        return bounding_box(bbox)


def _default_via_drill(net: str | None, constraints: DesignConstraints, root: SExpr) -> float | None:
    """The drill KiCad 5 uses for a via without one: its net class's via_drill, else the board default."""
    classes = constraints.net_classes
    cls = next((c for c in classes if net and net in c.nets), None) or next(
        (c for c in classes if c.name == "Default"), None
    )
    if cls is not None and cls.via_drill:
        return cls.via_drill
    setup = root.child("setup")
    return setup.number("via_drill") if setup is not None else None


#: What a zone says about its own pads, and what a pad or footprint says about zones (a number).
_PAD_CONNECTION = {"no": "none", "yes": "solid", "thru_hole_only": "thru_hole_only"}
_ZONE_CONNECT = {"0": "none", "1": "thermal", "2": "solid", "3": "thru_hole_only"}
_ISLANDS = {"0": "always", "1": "never", "2": "below_area"}

_DRAWINGS = {"gr_line", "gr_arc", "gr_circle", "gr_rect", "gr_poly", "gr_curve"}
_TEXT_SIZE = 1.27  # mm; KiCad's, for a text without a size (50 mils)


def has_arcs(pts: SExpr | None) -> bool:
    """Whether a polygon has rounded edges; its points are then only samples of them."""
    return pts is not None and pts.child("arc") is not None


def _copper_of(node: SExpr, ctx: _Context) -> str:
    """The copper layer of a KiCad 9 track whose solder mask is open: it lists the mask layer too."""
    names = node.child("layers")
    copper = ctx.copper_layers
    return next((n for n in names.atoms() if n in copper), "") if names is not None else ""


def _uuid(node: SExpr) -> str | None:
    return node.atom("uuid") or node.atom("tstamp")


def _allowed(rule: str | None) -> bool | None:
    if rule is None:
        return None
    return rule == "allowed"


def _fmt(v: float | None) -> str:
    return "-" if v is None else f"{v:.6f}"


def _derived(prefix: str, *parts: object) -> str:
    raw = "|".join(_fmt(p) if isinstance(p, float) or p is None else str(p) for p in parts)
    return f"{prefix}:{hashlib.sha1(raw.encode(), usedforsecurity=False).hexdigest()[:16]}"


def assign_ids(
    components: list[Component],
    tracks: list[Track],
    vias: list[Via],
    zones: list[Zone],
    graphics: Iterable[Graphic] = (),
    texts: Iterable[Text] = (),
) -> None:
    """Give every object a stable ``id``: its source UUID when present and unique, otherwise one
    derived from its content (so re-parsing the same file yields the same ids). Duplicates get
    a ``~n`` suffix in file order."""
    used: set[str] = set()

    def claim(candidate: str) -> str:
        out, n = candidate, 1
        while out in used:
            n += 1
            out = f"{candidate}~{n}"
        used.add(out)
        return out

    def pick(uuid: str | None, derived: str) -> str:
        return claim(uuid) if uuid and uuid not in used else claim(derived)

    for c in components:
        c.id = pick(c.uuid, _derived("fp", c.reference, c.footprint, c.position.x, c.position.y, c.side))
        for p in c.pads:
            p.id = pick(p.uuid, f"{c.id}/pad:{p.number}")
    for t in tracks:
        mid = (t.mid.x, t.mid.y) if t.mid else (None, None)
        t.id = pick(
            t.uuid, _derived("trk", t.kind, t.layer, t.start.x, t.start.y, t.end.x, t.end.y, *mid, t.width, t.net)
        )
    for v in vias:
        v.id = pick(v.uuid, _derived("via", v.position.x, v.position.y, v.diameter, v.drill, ",".join(v.layers), v.net))
    for z in zones:
        z.id = pick(z.uuid, _derived("zone", ",".join(z.layers), z.net, *[f"{p.x:.6f},{p.y:.6f}" for p in z.outline]))
    for g in graphics:
        g.id = pick(g.uuid, _derived("gfx", g.kind, g.layer, g.width, *[f"{p.x:.6f},{p.y:.6f}" for p in g.points]))
    for x in texts:
        x.id = pick(x.uuid, _derived("txt", x.layer, x.position.x, x.position.y, x.rotation, x.text))


def _angle(deg: float) -> float:
    """Normalize an angle to [0, 360)."""
    a = round(deg % 360.0, 6)
    return 0.0 if a in (0.0, 360.0) else a


def _is_number(token: str) -> bool:
    try:
        float(token)
    except ValueError:
        return False
    return True


def _poly_points(pts: SExpr | None) -> list[geo.Vec]:
    if pts is None:
        return []
    out: list[geo.Vec] = []
    for item in pts.children():
        if item.name == "xy":
            p = _xy(item)
            if p:
                out.append(p)
        elif item.name == "arc":
            s, m, e = _xy(item.child("start")), _xy(item.child("mid")), _xy(item.child("end"))
            if s and m and e:
                seg = geo.sample_arc(s, m, e)
                out.extend(seg[1:] if out and out[-1] == s else seg)
    return out
