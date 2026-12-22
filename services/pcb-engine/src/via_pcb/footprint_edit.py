"""Text edits that put one KiCad footprint into a requested state, in its original file.

``footprint_edits`` compares the requested state (position, rotation, side, lock, reference, value,
fields, flags, pad nets) with the footprint's source and returns the smallest set of replacements.
Nothing is regenerated: what isn't named by the request keeps its exact bytes.

The geometry follows KiCad's own Move, Rotate and Flip (checked against KiCad itself, see
``scripts/kicad_compare``):

* Pads, texts and drawings are stored relative to the footprint, so a move or a rotation leaves them
  alone. Pad and text *angles* are stored absolute and turn with the part. Keep-out zones inside a
  footprint are stored in board coordinates and have to be carried along point by point.
* A flip mirrors the part about its own X axis: local Y changes sign, F.* and B.* layers swap, a
  pad's own angle changes sign, text is mirrored. Inner copper layers are counted from the other side.
* After a turn, text marked "keep upright" that would read upside down is turned by 180 degrees and
  its justification swapped, so it stays where it was and stays readable.

Anything a request would touch that isn't understood raises ``LookupError`` with the reason; the
caller refuses the change. It is never approximated.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

from via_pcb import geometry as geo
from via_pcb.models import Layer, LayerKind, PCBDesign, Side
from via_pcb.parser import SExpr, SpannedSExpr, atom_spans

Edit = tuple[int, int, str]

#: File format versions that changed how a footprint stores things.
V6 = 20211014  # (property ...) and the attr flags (first KiCad 6 release)
V8_DNP = 20230410  # the "dnp" attribute
V8_FIELDS = 20230620  # properties carry a position, a layer and text effects
V8_BOOLS = 20231212  # (locked yes) instead of a bare "locked"

FLAGS = ("exclude_from_pos_files", "exclude_from_bom", "dnp")

#: Fields the schematic or the library owns: never edited through ``properties``.
RESERVED_FIELDS = {"Reference", "Value", "Footprint", "Sheetfile", "Sheetname", "Sheet file", "Sheet name"}
#: Fields KiCad 8+ always writes: clearing one keeps the (empty) field.
STANDARD_FIELDS = {"Datasheet", "Description"}

_JUSTIFY_SWAP = {"left": "right", "right": "left", "top": "bottom", "bottom": "top"}
_TEXTS = {"fp_text", "property"}
_SHAPES = {"fp_line", "fp_arc", "fp_circle", "fp_rect", "fp_poly", "fp_curve", "fp_text_box"}
_POINTS = {"start", "mid", "end", "center", "xy"}
#: Children that hold no board geometry. Anything not known here blocks a move, turn or flip.
_NO_GEOMETRY = {
    "at", "layer", "uuid", "tstamp", "tedit", "descr", "tags", "path", "sheetname", "sheetfile", "attr", "locked",
    "placed", "model", "group", "private_layers", "net_tie_pad_groups", "solder_mask_margin", "solder_paste_margin",
    "solder_paste_ratio", "solder_paste_margin_ratio", "clearance", "zone_connect", "thermal_width", "thermal_gap",
    "autoplace_cost90", "autoplace_cost180", "embedded_fonts", "embedded_files", "component_classes", "version",
    "generator", "generator_version",
}  # fmt: skip


def is_editable_field(name: str) -> bool:
    return bool(name) and name not in RESERVED_FIELDS and not name.startswith("ki_")


def fmt(v: float) -> str:
    out = f"{float(v):.6f}".rstrip("0").rstrip(".")
    return "0" if out in ("-0", "") else out


def quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


def span(node: SExpr) -> tuple[int, int]:
    assert isinstance(node, SpannedSExpr)
    return node.start, node.end


def line_start(text: str, pos: int) -> int:
    return text.rfind("\n", 0, pos) + 1


def _norm(angle: float) -> float:
    """Degrees in [0, 360), without the floating-point dust that would turn 0 into 359.999999."""
    return round(angle % 360, 6) % 360


def _float(tok: str) -> float | None:
    try:
        return float(tok)
    except ValueError:
        return None


def drop(text: str, node: SExpr) -> Edit:
    """Remove a node, and its line with it when it starts one."""
    s, e = span(node)
    ls = line_start(text, s)
    return (ls - 1 if ls > 0 and not text[ls:s].strip() else s, e, "")


def after(text: str, node: SExpr, new: str) -> Edit:
    """Insert ``new`` behind ``node``: on a line of its own, indented alike, when ``node`` starts a line."""
    s, e = span(node)
    indent = text[line_start(text, s) : s]
    return (e, e, ("\n" + indent if not indent.strip() else " ") + new)


class LayerFlip:
    """Which layer a flipped part's layer becomes. Copper names come from the board's own table,
    because KiCad 5 boards may rename copper layers."""

    def __init__(self, layers: list[Layer]) -> None:
        order = {Side.TOP: 0, Side.INNER: 1, Side.BOTTOM: 2}
        copper = sorted(
            (la for la in layers if la.kind == LayerKind.COPPER), key=lambda la: (order.get(la.side, 1), la.index)
        )
        self.copper = {a.name: b.name for a, b in zip(copper, reversed(copper), strict=True)}
        # KiCad 9 can assign user layers to a side and pairs them by name; that isn't modelled.
        self.sided_user = {la.name for la in layers if la.source_type in {"front", "back"}}

    def __call__(self, name: str) -> str:
        if name in self.copper:
            return self.copper[name]
        if name in self.sided_user:
            raise LookupError(f"it uses {name}, a user layer assigned to one board side, which VIA can't flip")
        if name[:2] == "F.":
            return "B." + name[2:]
        if name[:2] == "B.":
            return "F." + name[2:]
        return name  # *.Cu, F&B.Cu, Edge.Cuts, user layers

    def has_side(self, name: str) -> bool:
        return name in self.copper or name[:2] in {"F.", "B."}


@dataclass
class BoardContext:
    """What editing a footprint needs to know about its board."""

    text: str
    version: int
    flip: LayerFlip
    #: net name -> its code in the net table; empty when the file has no table (nets are stored by name).
    net_codes: dict[str, int] = field(default_factory=dict)
    net_names: set[str] = field(default_factory=set)

    @classmethod
    def of(cls, text: str, root: SExpr, design: PCBDesign) -> BoardContext:
        raw = root.atom("version") or ""
        codes = {n.atoms()[1]: int(n.atoms()[0]) for n in root.children("net") if len(n.atoms()) > 1}
        return cls(
            text=text, version=int(raw) if raw.isdigit() else 0, flip=LayerFlip(design.layers),
            net_codes=codes, net_names={n.name for n in design.nets},
        )  # fmt: skip


def _replace_atom(text: str, node: SExpr, index: int, value: str) -> Edit | None:
    """Replace a node's ``index``-th atom argument, quoted if it was quoted (or has to be)."""
    s, e = atom_spans(text, node)[index + 1]
    raw = text[s:e]
    new = quote(value) if raw[:1] == '"' or not value or re.search(r'[\s()"]', value) else value
    return None if new == raw else (s, e, new)


def _walk(node: SExpr) -> Iterator[SExpr]:
    for child in node.children():
        yield child
        yield from _walk(child)


class _Footprint:
    def __init__(self, ctx: BoardContext, node: SExpr, want: dict[str, Any], ident: str | None) -> None:
        self.ctx, self.node, self.want = ctx, node, want
        self.ident = ident or node.atom("uuid") or node.atom("tstamp") or ""
        self.text = ctx.text
        self.edits: list[Edit] = []
        at = node.child("at")
        nums = [_float(a) for a in at.atoms()] if at is not None else []
        if at is None or len(nums) < 2 or nums[0] is None or nums[1] is None:
            raise LookupError("the footprint has no position")
        self.at = at
        self.x0, self.y0 = nums[0], nums[1]
        self.r0 = (nums[2] or 0.0) if len(nums) > 2 else 0.0
        self.x1 = float(want.get("x", self.x0))
        self.y1 = float(want.get("y", self.y0))
        self.r1 = _norm(float(want["rotation"])) if "rotation" in want else self.r0
        layer = node.atom("layer") or "F.Cu"
        names = list(ctx.flip.copper)
        self.bottom = bool(names) and layer == names[-1]
        if "side" in want and layer not in (names[:1] + names[-1:]):
            raise LookupError(f"it sits on {layer}, which isn't an outer copper layer")
        self.flipped = "side" in want and (want["side"] == "bottom") != self.bottom
        if self.flipped and len(names) < 2:
            raise LookupError("the board has no copper layer on the other side")
        self.moved = (self.x1, self.y1) != (self.x0, self.y0)
        self.turned = bool(_norm(self.r1 - self.r0))

    # ---------------------------------------------------------------- helpers
    def edit(self, e: Edit | None) -> None:
        if e is not None:
            self.edits.append(e)

    def put(self, node: SExpr, new: str) -> None:
        s, e = span(node)
        if self.text[s:e] != new:
            self.edits.append((s, e, new))

    def carry(self, x: float, y: float) -> geo.Vec:
        """Where a point stored in board coordinates goes when the part takes it along."""
        if not (self.turned or self.flipped):
            return (x + self.x1 - self.x0, y + self.y1 - self.y0)
        lx, ly = geo.rotate((x - self.x0, y - self.y0), -self.r0)
        return geo.to_board((lx, -ly if self.flipped else ly), (self.x1, self.y1), self.r1)

    def carry_points(self, node: SExpr) -> None:
        for n in _walk(node):
            if n.name in _POINTS:
                a = [_float(t) for t in n.atoms()]
                if len(a) < 2 or a[0] is None or a[1] is None:
                    raise LookupError(f"its {node.name} has a point VIA can't read")
                x, y = self.carry(a[0], a[1])
                self.put(n, f"({n.name} {fmt(x)} {fmt(y)})")

    def mirror_y(self, node: SExpr) -> None:
        """Change the sign of Y in every point stored relative to the footprint (or pad)."""
        for n in _walk(node):
            a = n.atoms()
            if n.name in _POINTS and len(a) >= 2 and _float(a[1]) is not None:
                self.put(n, f"({n.name} {a[0]} {fmt(-float(a[1]))})")
            elif n.name == "angle" and a and _float(a[0]) is not None:  # arc sweep, text box angle
                self.put(n, f"(angle {fmt(-float(a[0]))})")

    def flip_layers(self, node: SExpr) -> None:
        for name in ("layer", "layers"):
            for n in node.children(name):
                for i, layer in enumerate(n.atoms()):
                    if layer != "knockout":
                        self.edit(_replace_atom(self.text, n, i, self.ctx.flip(layer)))

    def at_edit(self, node: SExpr, angle: float, keep_zero: bool) -> None:
        """Rewrite a pad's or text's (at ...): its own Y for a flip, and its absolute angle."""
        a = node.atoms()
        has_angle = len(a) > 2 and _float(a[2]) is not None
        rest = a[3:] if has_angle else a[2:]
        y = fmt(-float(a[1])) if self.flipped else a[1]
        parts = [a[0], y, *([fmt(angle)] if angle or keep_zero else []), *rest]
        self.put(node, f"(at {' '.join(parts)})")

    # --------------------------------------------------------------- geometry
    def geometry(self, skip: set[int]) -> None:
        if not (self.moved or self.turned or self.flipped):
            return
        for child in self.node.children():
            name = child.name or ""
            if name not in _NO_GEOMETRY and name not in _TEXTS and name not in _SHAPES and name not in {"pad", "zone"}:
                raise LookupError(f"it contains a {name.replace('_', ' ')}, which VIA can't carry along")
        angle = f" {fmt(self.r1)}" if self.turned and self.r1 else ""
        if not self.turned:  # keep the angle exactly as it is written
            old = self.at.atoms()
            angle = f" {old[2]}" if len(old) > 2 else ""
        x, y = self.at.atoms()[:2]
        if self.moved:
            x, y = fmt(self.x1), fmt(self.y1)
        self.put(self.at, f"(at {x} {y}{angle})")
        if self.flipped:
            self.flip_layers(self.node)
        for child in self.node.children():
            if id(child) in skip:
                continue
            if child.name == "pad":
                self.pad(child)
            elif child.name in _TEXTS:
                self.place_text(child)
            elif child.name in _SHAPES:
                if self.flipped:
                    self.mirror_y(child)
                    self.flip_layers(child)
                    if child.name == "fp_text_box":
                        self.justify(child, swap=False)
            elif child.name == "zone":
                self.carry_points(child)
                if self.flipped:
                    self.flip_layers(child)
                    for fill in child.children("filled_polygon"):
                        self.flip_layers(fill)
            for cache in child.children("render_cache"):
                # Outline-font glyphs cached in board coordinates. KiCad rebuilds a missing cache.
                if self.turned or self.flipped:
                    self.edit(drop(self.text, cache))
                else:
                    self.carry_points(cache)

    def own_angle(self, at: SExpr) -> float:
        """A pad's or text's angle relative to the footprint. The file stores the sum; none means 0."""
        a = at.atoms()
        return ((_float(a[2]) or 0.0) if len(a) > 2 else 0.0) - self.r0

    def pad(self, pad: SExpr) -> None:
        if not (self.turned or self.flipped):
            return
        at = pad.child("at")
        if at is None or len(at.atoms()) < 2:
            raise LookupError("one of its pads has no position")
        own = self.own_angle(at)
        self.at_edit(at, _norm(self.r1 - own if self.flipped else self.r1 + own), keep_zero=False)
        if not self.flipped:
            return
        if pad.child("padstack") is not None:
            raise LookupError("one of its pads has a different shape per layer, which VIA can't flip")
        self.flip_layers(pad)
        drill = pad.child("drill")
        for n in ((drill.child("offset") if drill is not None else None), pad.child("rect_delta")):
            if n is not None and len(n.atoms()) >= 2:
                a = n.atoms()
                self.put(n, f"({n.name} {a[0]} {fmt(-float(a[1]))})")
        chamfer = pad.child("chamfer")
        if chamfer is not None:
            swap = {"top_left": "bottom_left", "bottom_left": "top_left",
                    "top_right": "bottom_right", "bottom_right": "top_right"}  # fmt: skip
            self.put(chamfer, f"(chamfer {' '.join(swap.get(a, a) for a in chamfer.atoms())})")
        primitives = pad.child("primitives")
        if primitives is not None:
            self.mirror_y(primitives)

    def place_text(self, node: SExpr) -> None:
        at = node.child("at")
        if at is None or not (self.turned or self.flipped):
            return  # KiCad 6/7 properties have no place on the board
        if len(at.atoms()) < 2:
            raise LookupError("one of its texts has no position")
        own = self.own_angle(at)
        angle = _norm(self.r1 + (180 - own if self.flipped else own))
        unlocked = node.child("unlocked")
        free = at.has_atom("unlocked") or (unlocked is not None and unlocked.atoms() != ["no"])
        upside_down = angle >= 180 and not free
        if upside_down:
            angle -= 180
        self.at_edit(at, angle, keep_zero=True)
        if self.flipped:
            self.flip_layers(node)
        if self.flipped or upside_down:
            self.justify(node, swap=upside_down)

    def justify(self, node: SExpr, *, swap: bool) -> None:
        layer = node.atom("layer") or ""
        mirror = self.flipped and self.ctx.flip.has_side(layer)
        effects = node.child("effects")
        just = effects.child("justify") if effects is not None else None
        old = just.atoms() if just is not None else []
        new = [_JUSTIFY_SWAP.get(a, a) if swap else a for a in old if a != "mirror"]
        if ("mirror" in old) != mirror:
            new.append("mirror")
        if new == old:
            return
        out = f"(justify {' '.join(new)})"
        if just is not None:
            self.edit(drop(self.text, just)) if not new else self.put(just, out)
        elif effects is not None:
            last = [*effects.children()]
            self.edit(after(self.text, last[-1], out) if last else (span(effects)[1] - 1, span(effects)[1] - 1, out))
        else:
            self.edit((span(node)[1] - 1, span(node)[1] - 1, f" (effects {out})"))

    # ------------------------------------------------------------- properties
    def lock(self) -> None:
        if "locked" not in self.want:
            return
        child = self.node.child("locked")
        atoms = atom_spans(self.text, self.node)
        bare = next((sp for sp in atoms[1:] if self.text[sp[0] : sp[1]] == "locked"), None)
        now = bare is not None or (child is not None and child.atoms() != ["no"])
        if bool(self.want["locked"]) == now:
            return
        if now:
            if child is not None:
                self.edit(drop(self.text, child))
            if bare is not None:
                self.edit((bare[0] - 1, bare[1], ""))
        elif child is not None:
            self.put(child, "(locked yes)")
        elif self.ctx.version >= V8_BOOLS:
            layer = self.node.child("layer")
            s = span(layer if layer is not None else self.at)[0]
            indent = self.text[line_start(self.text, s) : s]
            self.edit((s, s, "(locked yes)" + ("\n" + indent if not indent.strip() else " ")))
        else:
            self.edit((atoms[1][1], atoms[1][1], " locked"))

    def names(self) -> None:
        """Reference and value: a text in KiCad 5-7, a field in 8+, sometimes both."""
        for key in ("reference", "value"):
            if key not in self.want:
                continue
            found = False
            for n in self.node.children():
                a = n.atoms()
                if len(a) >= 2 and ((n.name == "fp_text" and a[0] == key)
                                    or (n.name == "property" and a[0] == key.capitalize())):  # fmt: skip
                    self.edit(_replace_atom(self.text, n, 1, str(self.want[key])))
                    found = True
            if not found:
                raise LookupError(f"the footprint has no {key} text to change")

    def fields(self) -> set[int]:
        """Edit, add and remove user fields. Returns the nodes that go away."""
        gone: set[int] = set()
        wanted: dict[str, str | None] = self.want.get("properties") or {}
        if not wanted:
            return gone
        if self.ctx.version < V6:
            raise LookupError("KiCad 5 boards can't store fields; save the board with KiCad 6 or later first")
        for name, value in wanted.items():
            if not is_editable_field(name):
                raise LookupError(f"the {name} field belongs to the schematic or the library")
            nodes = [n for n in self.node.children("property") if len(n.atoms()) >= 2 and n.atoms()[0] == name]
            for node in nodes:
                if value or (name in STANDARD_FIELDS and self.ctx.version >= V8_FIELDS):
                    self.edit(_replace_atom(self.text, node, 1, value or ""))
                else:
                    gone.add(id(node))
                    self.edit(drop(self.text, node))
            if value and not nodes:
                self.edit(after(self.text, self.last_header_node(), self.new_field(name, value)))
        return gone

    def last_header_node(self) -> SExpr:
        props = [n for n in self.node.children("property")]
        return props[-1] if props else self.at

    def new_field(self, name: str, value: str) -> str:
        if self.ctx.version < V8_FIELDS:
            return f"(property {quote(name)} {quote(value)})"
        bottom = self.bottom != self.flipped
        mirror = " (justify mirror)" if bottom else ""
        ident = uuid.uuid5(uuid.NAMESPACE_OID, f"{self.ident}/{name}")
        return (
            f"(property {quote(name)} {quote(value)} (at 0 0 {fmt(_norm(self.r1))}) (unlocked yes)"
            f' (layer "{"B" if bottom else "F"}.Fab") (hide yes) (uuid "{ident}")'
            f" (effects (font (size 1 1) (thickness 0.15)){mirror}))"
        )

    def flags(self) -> None:
        wanted: dict[str, bool] = self.want.get("flags") or {}
        attr = self.node.child("attr")
        old = attr.atoms() if attr is not None else []
        change = {k: bool(v) for k, v in wanted.items() if bool(v) != (k in old)}
        if not change:
            return
        for name in change:
            if name not in FLAGS:
                raise LookupError(f"{name} isn't a flag VIA can set")
            if self.ctx.version < (V8_DNP if name == "dnp" else V6):
                need = "KiCad 8" if name == "dnp" else "KiCad 6"
                raise LookupError(f"this board's format can't store that setting; save it with {need} or later first")
        new = [a for a in old if change.get(a, True)] + [k for k in FLAGS if change.get(k)]
        if attr is None:
            self.edit(after(self.text, self.last_header_node(), f"(attr {' '.join(new)})"))
        elif new:
            self.put(attr, f"(attr {' '.join(new)})")
        else:
            self.edit(drop(self.text, attr))

    def nets(self) -> None:
        wanted: dict[str, str | None] = self.want.get("pad_nets") or {}
        pads = list(self.node.children("pad"))
        for key, net in wanted.items():
            if not str(key).isdigit() or int(key) >= len(pads):
                raise LookupError(f"it has no pad {key}")
            pad = pads[int(key)]
            node = pad.child("net")
            if not net:
                if node is not None and node.atoms()[:1] != ["0"]:
                    self.edit(drop_inline(self.text, node))
                continue
            if net not in (self.ctx.net_codes or self.ctx.net_names):
                raise LookupError(f"the board has no net called {net}")
            code = self.ctx.net_codes.get(net)
            new = f"(net {quote(net)})" if code is None else f"(net {code} {quote(net)})"
            if node is None:
                self.edit(after(self.text, pad.child("layers") or pad.child("size") or pad.child("at") or pad, new))
            elif node.atoms() != ([net] if code is None else [str(code), net]):
                self.put(node, new)

    def run(self) -> list[Edit]:
        gone = self.fields()
        self.geometry(gone)
        self.lock()
        self.names()
        self.flags()
        self.nets()
        return self.edits


def drop_inline(text: str, node: SExpr) -> Edit:
    """Remove a node together with the space before it (or its line when it starts one)."""
    s, e, _ = drop(text, node)
    return (s - 1 if s == span(node)[0] and text[s - 1] == " " else s, e, "")


def footprint_edits(ctx: BoardContext, node: SExpr, want: dict[str, Any], ident: str | None = None) -> list[Edit]:
    """The edits that give ``node`` the state in ``want`` (see ``via_opt.changes`` for its keys)."""
    return _Footprint(ctx, node, want, ident).run()


def splice(text: str, edits: list[Edit], start: int = 0, end: int | None = None) -> str:
    """``text[start:end]`` with non-overlapping ``edits`` applied. Insertions keep their order."""
    out: list[str] = []
    pos = start
    for s, e, new in sorted(edits, key=lambda x: (x[0], x[1])):
        out += (text[pos:s], new)
        pos = e
    out.append(text[pos : len(text) if end is None else end])
    return "".join(out)


def copy_footprint(ctx: BoardContext, node: SExpr, want: dict[str, Any], new_id: str) -> str:
    """A new footprint's text: a copy of ``node`` in state ``want``, with an identity of its own.

    Its link to a schematic symbol (path and sheet) is left out, as when KiCad pastes a footprint:
    two footprints must not claim the same symbol."""
    text = ctx.text
    edits = footprint_edits(ctx, node, want, ident=new_id)
    links = [
        n for n in node.children()
        if n.name in {"path", "sheetname", "sheetfile"}
        or (n.name == "property" and n.atoms() and n.atoms()[0] in {"Sheetname", "Sheetfile"})
    ]  # fmt: skip
    ids: dict[str, str] = {}
    own = node.child("uuid") or node.child("tstamp")
    for n in _walk(node):
        if n.name in {"uuid", "tstamp"} and n.atoms():
            old = n.atoms()[0]
            short = len(old) == 8  # KiCad 5 timestamps
            fresh = new_id if n is own else str(uuid.uuid5(uuid.NAMESPACE_OID, f"{new_id}/{old}"))
            ids[old] = fresh.replace("-", "")[:8].upper() if short else fresh
            edits.append((*atom_spans(text, n)[1], _like(text, n, ids[old])))
    for g in node.children("group"):
        members = g.child("members")
        if members is not None:
            for sp, member in zip(atom_spans(text, members)[1:], members.atoms(), strict=True):
                if member in ids:
                    edits.append((*sp, _like(text, members, ids[member])))
    dropped = [drop(text, n) for n in links]
    edits = [e for e in edits if not any(s <= e[0] and e[1] <= t for s, t, _ in dropped)] + dropped
    s, e = span(node)
    return splice(text, edits, s, e)


def _like(text: str, node: SExpr, value: str) -> str:
    s, _ = atom_spans(text, node)[1]
    return f'"{value}"' if text[s] == '"' else value
