"""Explicit design changes: the only way VIA Optimize and VIA Studio edit a design.

A change names its target by stable id (and source UUID when known), records the value before and
after, why, and where it came from. ``apply`` produces a *new* design; the original is never mutated.
``via_opt.export`` writes supported changes into the original file (see docs/CHANGE_MANAGEMENT.md).

Studio edits are absolute: ``edit_component``, ``edit_track`` and ``edit_via`` say what an object's state
*is* afterwards, not by how much it moved. A draft can therefore be replayed, undone and merged
(``collapse``) without drift. New objects bring their own identifier, so later edits can name them.
"""

from __future__ import annotations

import unicodedata
import uuid
from collections import Counter
from enum import StrEnum
from typing import Annotated, Any, ClassVar, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StringConstraints,
    ValidationError,
    model_validator,
)

from via_pcb import geometry as geo
from via_pcb.footprint_edit import V6, V8_DNP, LayerFlip, is_editable_field
from via_pcb.models import Component, Graphic, Pad, PadType, PCBDesign, Point, Side, Track, Via
from via_pcb.outline import board_outline
from via_pcb.stats import design_stats


class ChangeKind(StrEnum):
    MOVE_COMPONENT = "move_component"  # after: {x, y}
    ROTATE_COMPONENT = "rotate_component"  # after: {rotation}
    EDIT_COMPONENT = "edit_component"  # after: ComponentState
    ADD_COMPONENT = "add_component"  # after: NewComponent; target.id is the new part's UUID
    REMOVE_COMPONENT = "remove_component"  # after: {}
    EDIT_TRACK = "edit_track"  # after: TrackState
    ADD_TRACK = "add_track"  # after: NewTrack; target.id is the new track's UUID
    REMOVE_TRACK = "remove_track"  # after: {}
    EDIT_VIA = "edit_via"  # after: ViaState
    ADD_VIA = "add_via"  # after: NewVia; target.id is the new via's UUID
    REMOVE_VIA = "remove_via"  # after: {}
    SET_TRACK_WIDTH = "set_track_width"  # after: {width}
    SET_TRACK_ENDS = "set_track_ends"  # after: TrackEnds
    MOVE_VIA = "move_via"  # after: {x, y}
    SET_VIA_SIZE = "set_via_size"  # after: {diameter, drill}
    SET_OUTLINE_RECT = "set_outline_rect"  # after: {min_x, min_y, max_x, max_y}
    SET_COPPER_LAYER_COUNT = "set_copper_layer_count"  # after: {count}; not applicable automatically


#: Kinds ``via_pcb.patch`` can write back into a KiCad file. Others need manual work in the EDA tool.
EXPORTABLE = set(ChangeKind) - {ChangeKind.SET_COPPER_LAYER_COUNT}

#: Kinds that set part of an object's state, and the kind that can set all of it.
_STATE_KINDS = {
    ChangeKind.MOVE_COMPONENT: ChangeKind.EDIT_COMPONENT, ChangeKind.ROTATE_COMPONENT: ChangeKind.EDIT_COMPONENT,
    ChangeKind.EDIT_COMPONENT: ChangeKind.EDIT_COMPONENT,
    ChangeKind.SET_TRACK_WIDTH: ChangeKind.EDIT_TRACK, ChangeKind.SET_TRACK_ENDS: ChangeKind.EDIT_TRACK,
    ChangeKind.EDIT_TRACK: ChangeKind.EDIT_TRACK,
    ChangeKind.MOVE_VIA: ChangeKind.EDIT_VIA, ChangeKind.SET_VIA_SIZE: ChangeKind.EDIT_VIA,
    ChangeKind.EDIT_VIA: ChangeKind.EDIT_VIA,
}  # fmt: skip
_ADDS = {ChangeKind.ADD_COMPONENT, ChangeKind.ADD_TRACK, ChangeKind.ADD_VIA}
_REMOVES = {ChangeKind.REMOVE_COMPONENT, ChangeKind.REMOVE_TRACK, ChangeKind.REMOVE_VIA}
_MAPS = {"properties", "flags", "pad_nets"}


# ---------------------------------------------------------------- what a change may set


def _angle(deg: float) -> float:
    return round(deg % 360, 6) % 360


def _one_line(s: str) -> str:
    if any(unicodedata.category(c) in {"Cc", "Cs", "Zl", "Zp"} for c in s):
        raise ValueError("must be a single line without control characters")
    return s


Coord = Annotated[float, Field(strict=True, ge=-2000, le=2000, allow_inf_nan=False)]
#: Track widths, via diameters and drills.
Size = Annotated[float, Field(strict=True, ge=0.001, le=100, allow_inf_nan=False)]
Angle = Annotated[float, Field(strict=True, ge=-360, le=360, allow_inf_nan=False), AfterValidator(_angle)]
Line = Annotated[str, StringConstraints(max_length=2000), AfterValidator(_one_line)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128), AfterValidator(_one_line)]
PadIndex = Annotated[str, StringConstraints(pattern=r"^\d{1,5}$")]


class _After(BaseModel):
    """What a change sets. Anything not given stays as it is, so a given value can't be null."""

    model_config = ConfigDict(extra="forbid")

    #: What a new object can't do without.
    needs: ClassVar[set[str]] = set()

    @model_validator(mode="after")
    def _given_values(self) -> Self:
        for name in self.model_fields_set:
            if getattr(self, name) is None:
                raise ValueError(f"{name} can't be null")
        missing = self.needs - self.model_fields_set
        if missing:
            raise ValueError(f"a new object needs {', '.join(sorted(missing))}")
        return self


class XY(BaseModel):
    model_config = ConfigDict(extra="forbid")

    x: Coord
    y: Coord


class ComponentState(_After):
    x: Coord | None = None
    y: Coord | None = None
    rotation: Angle | None = None
    side: Literal["top", "bottom"] | None = None
    locked: StrictBool | None = None
    reference: Name | None = None
    value: Line | None = None
    #: Field name -> text; null (or empty) removes the field.
    properties: dict[Name, Line | None] | None = None
    flags: dict[Literal["exclude_from_bom", "exclude_from_pos_files", "dnp"], StrictBool] | None = None
    #: Position of the pad in the footprint -> net name; null disconnects it.
    pad_nets: dict[PadIndex, Line | None] | None = None


class NewComponent(ComponentState):
    """A copy of a footprint that is on the board in the base revision, in a state of its own."""

    needs = {"x", "y", "rotation", "side", "reference"}

    copy_of: Annotated[str, StringConstraints(max_length=300)]


class TrackEnds(_After):
    start: XY | None = None
    end: XY | None = None


class TrackState(TrackEnds):
    width: Size | None = None
    layer: Name | None = None
    #: Net name; empty for none.
    net: Line | None = None
    locked: StrictBool | None = None


class NewTrack(TrackState):
    """A straight track."""

    needs = {"start", "end", "width", "layer"}


class ViaState(_After):
    x: Coord | None = None
    y: Coord | None = None
    diameter: Size | None = None
    drill: Size | None = None
    #: Net name; empty for none.
    net: Line | None = None
    locked: StrictBool | None = None


class NewVia(ViaState):
    """A through via."""

    needs = {"x", "y", "diameter", "drill"}


_AFTER: dict[ChangeKind, type[BaseModel]] = {
    ChangeKind.EDIT_COMPONENT: ComponentState, ChangeKind.ADD_COMPONENT: NewComponent,
    ChangeKind.EDIT_TRACK: TrackState, ChangeKind.ADD_TRACK: NewTrack, ChangeKind.SET_TRACK_ENDS: TrackEnds,
    ChangeKind.EDIT_VIA: ViaState, ChangeKind.ADD_VIA: NewVia, ChangeKind.MOVE_VIA: XY,
    **dict.fromkeys(_REMOVES, _After),
}  # fmt: skip


#: Any text without NUL, which the database can't store.
STORABLE = r"^[^\x00]*$"


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: str = Field(max_length=32, pattern=STORABLE, description="component | track | via | outline | stackup")
    id: str = Field(max_length=300, pattern=STORABLE)
    uuid: str | None = Field(default=None, max_length=300, pattern=STORABLE)
    label: str | None = Field(default=None, max_length=300, pattern=STORABLE)

    @property
    def name(self) -> str:
        return self.label or f"{self.kind} {self.id}"


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: ChangeKind
    target: Target
    before: dict[str, Any]
    after: dict[str, Any]
    reason: str
    source: str = Field(default="via_optimize", description="via_optimize | user | ai_suggestion")
    finding_ids: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _known_after(self) -> Self:
        model = _AFTER.get(self.kind)
        if model is None:
            return self
        try:
            self.after = model.model_validate(self.after).model_dump(exclude_unset=True)
        except ValidationError as exc:
            errors = (f"{'.'.join(map(str, e['loc'])) or self.kind.value}: {e['msg']}" for e in exc.errors())
            raise ValueError("; ".join(errors)) from None
        if self.kind in _ADDS:
            try:
                self.target.id = str(uuid.UUID(self.target.id))
            except ValueError:
                raise ValueError("a new object needs a UUID as its target id") from None
        return self

    @property
    def exportable(self) -> bool:
        return self.kind in EXPORTABLE


_COMPONENT_KINDS = {k for k in ChangeKind if k.value.endswith("_component")}
_TRACK_KINDS = {k for k in ChangeKind if "track" in k.value}
_VIA_KINDS = {k for k in ChangeKind if "via" in k.value}


class UnsupportedChange(ValueError):
    """The change can't be applied to the normalized model automatically."""


# -------------------------------------------------------------------- draft -> net changes


def _merge(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """``new`` on top of ``old``: named values replace, the maps of fields, flags and pad nets merge."""
    return {**old, **{k: {**old.get(k, {}), **v} if k in _MAPS else v for k, v in new.items()}}


def collapse(changes: list[Change]) -> list[Change]:
    """One net change per object from a sequence of edits, in the order the objects were first touched."""
    net: dict[tuple[str, str], Change] = {}
    for ch in changes:
        key = (ch.target.kind, ch.target.id)
        old = net.get(key)
        if old is None:
            net[key] = ch.model_copy(update={"kind": _STATE_KINDS.get(ch.kind, ch.kind)})
        elif old.kind in _REMOVES:
            raise ValueError(f"{ch.target.name} was deleted earlier and can't be changed")
        elif ch.kind in _REMOVES:
            if old.kind in _ADDS:
                del net[key]
            else:
                net[key] = ch
        elif ch.kind in _STATE_KINDS or (ch.kind == old.kind and ch.kind not in _ADDS):
            net[key] = old.model_copy(update={"after": _merge(old.after, ch.after)})
        else:
            raise ValueError(f"{ch.target.name} is changed in two ways that can't be combined")
    return list(net.values())


def _same(name: str, a: Any, b: Any) -> bool:
    if name in _MAPS:
        return all(_same("", (a or {}).get(k) or None, v or None) for k, v in b.items())
    if isinstance(b, dict):
        return all(_same(k, (a or {}).get(k), v) for k, v in b.items())
    if isinstance(b, float) and isinstance(a, (int, float)):
        d = abs(a - b)
        return min(d, 360 - d) < 1e-6 if name == "rotation" else d < 1e-6
    return a == b


def without_noops(changes: list[Change]) -> list[Change]:
    """Drop what a change sets to the value it already has (``before`` has to be filled in)."""
    out = []
    for ch in changes:
        if ch.kind in _ADDS or ch.kind in _REMOVES:
            out.append(ch)
            continue
        before: dict[str, Any] = {}
        after: dict[str, Any] = {}
        for k, v in ch.after.items():
            was = ch.before.get(k)
            if k in _MAPS:
                v = {n: x for n, x in v.items() if not _same(k, was, {n: x})}
                was = {n: (was or {}).get(n) for n in v}
                if not v:
                    continue
            if not _same(k, was, v):
                before[k], after[k] = was, v
        if after:
            out.append(ch.model_copy(update={"after": after, "before": before}))
    return out


def resolve(design: PCBDesign, changes: list[Change]) -> list[Change]:
    """``changes`` with ``before`` read from the design they apply to (never trusted from the caller).

    Raises ``LookupError`` or ``ValueError`` with a readable reason when one can't be applied to it."""
    comps = {c.id: c for c in design.components}
    tracks = {t.id: t for t in design.tracks}
    vias = {v.id: v for v in design.vias}
    version = int(design.source.format_version or 0) if (design.source.format_version or "").isdigit() else 0
    nets = {n.name for n in design.nets}
    copper = list(LayerFlip(design.layers).copper)
    taken = {*comps, *tracks, *vias, *(z.id for z in design.zones)}
    out = []
    for ch in changes:
        a, tid, name = ch.after, ch.target.id, ch.target.name
        before: dict[str, Any]
        if ch.kind in _ADDS:
            if tid in taken:
                raise ValueError(f"{name} is already on the board")
            taken.add(tid)
        if ch.kind in _COMPONENT_KINDS:
            c = comps.get(a["copy_of"] if ch.kind == ChangeKind.ADD_COMPONENT else tid)
            if c is None:
                raise LookupError(f"component {name} isn't in this revision")
            if ch.kind == ChangeKind.REMOVE_COMPONENT:
                before = {**_state(c, {"x", "y", "rotation", "side", "reference", "value"}), "footprint": c.footprint}
            else:
                _check_state(design, c, a, version, nets, name)
                before = {} if ch.kind == ChangeKind.ADD_COMPONENT else _state(c, set(a), a)
        elif ch.kind in _TRACK_KINDS or ch.kind in _VIA_KINDS:
            t, v = (tracks.get(tid), None) if ch.kind in _TRACK_KINDS else (None, vias.get(tid))
            now = _track_state(t) if t is not None else _via_state(v) if v is not None else {}
            if not now and ch.kind not in _ADDS:
                what = "track" if ch.kind in _TRACK_KINDS else "via"
                raise LookupError(f"{what} {ch.target.label or tid} isn't in this revision")
            if ch.kind in _REMOVES:
                before = now
            else:
                if t is not None and t.kind != "segment" and not {"start", "end"}.isdisjoint(a):
                    raise ValueError("only straight tracks can have their ends moved")
                _check_copper(a, {**now, **a}, copper, nets, ch.kind == ChangeKind.ADD_VIA)
                before = {k: now[k] for k in a if k in now}
        elif ch.kind == ChangeKind.SET_OUTLINE_RECT:
            before = design.outline.bbox.model_dump() if design.outline.bbox else {}
        else:
            raise LookupError(f"{ch.kind.value} can't be exported automatically")
        out.append(ch.model_copy(update={"before": before}))
    _check_references(design, out)
    return out


def _track_state(t: Track) -> dict[str, Any]:
    ends = {"start": {"x": t.start.x, "y": t.start.y}, "end": {"x": t.end.x, "y": t.end.y}}
    return {**ends, "width": t.width, "layer": t.layer, "net": t.net or "", "locked": t.locked}


def _via_state(v: Via) -> dict[str, Any]:
    size = {"diameter": v.diameter, "drill": v.drill}
    return {"x": v.position.x, "y": v.position.y, **size, "net": v.net or "", "locked": v.locked}


def _check_copper(a: dict[str, Any], state: dict[str, Any], copper: list[str], nets: set[str], new_via: bool) -> None:
    """``a`` is what a change gives a track or via, ``state`` what it is then altogether."""
    if a.get("net") and a["net"] not in nets:
        raise ValueError(f"the board has no net called {a['net']}")
    if ("start" in a or "end" in a) and state["start"] == state["end"]:
        raise ValueError("a track can't start and end at the same point")
    if "layer" in a and a["layer"] not in copper:
        raise ValueError(f"the board has no copper layer called {a['layer']}")
    if ("diameter" in a or "drill" in a) and state["drill"] >= state["diameter"]:
        raise ValueError("a via's drill has to be smaller than the via")
    if new_via and len(copper) < 2:
        raise ValueError("a via needs a board with two copper layers")


def _state(c: Component, names: set[str], like: dict[str, Any] | None = None) -> dict[str, Any]:
    """The parts of a component's current state called ``names``, with the same map keys as ``like``."""
    now: dict[str, Any] = {
        "x": c.position.x, "y": c.position.y, "rotation": c.rotation, "side": c.side.value, "locked": c.locked,
        "reference": c.reference, "value": c.value or "",
        "properties": {k: c.properties.get(k) for k in (like or {}).get("properties", {})},
        "flags": {k: k in c.attributes for k in (like or {}).get("flags", {})},
        "pad_nets": {k: c.pads[int(k)].net for k in (like or {}).get("pad_nets", {})},
    }  # fmt: skip
    return {k: v for k, v in now.items() if k in names}


def takes_net(pad: Pad, copper: set[str]) -> bool:
    """Whether KiCad keeps a net on this pad: it needs copper. A paste-only pad has none, nor has an
    unplated hole whose pad is no larger than the hole (the usual mounting hole)."""
    if copper.isdisjoint(pad.layers):
        return False
    if pad.type != PadType.NPTH or pad.drill is None or pad.shape not in {"circle", "oval"}:
        return True
    d, off = pad.drill, pad.drill.offset
    ring = pad.size.x > d.diameter or (pad.shape == "oval" and pad.size.y > (d.slot_length or d.diameter))
    return ring or (off is not None and (off.x, off.y) != (0, 0))


def _check_state(design: PCBDesign, c: Component, a: dict[str, Any], version: int, nets: set[str], name: str) -> None:
    """What the file couldn't hold is refused here, before a job is queued (the patcher checks again)."""
    if a.get("properties"):
        if version < V6:
            raise ValueError("KiCad 5 boards can't store fields; save the board with KiCad 6 or later first")
        locked = [k for k in a["properties"] if not is_editable_field(k)]
        if locked:
            raise ValueError(f"{name}: the {locked[0]} field belongs to the schematic or the library")
    for flag in a.get("flags", {}):
        if version < (V8_DNP if flag == "dnp" else V6):
            need = "KiCad 8" if flag == "dnp" else "KiCad 6"
            raise ValueError(f"this board's format can't store that setting; save it with {need} or later first")
    for i, net in a.get("pad_nets", {}).items():
        if int(i) >= len(c.pads):
            raise ValueError(f"{name} has no pad {i}")
        if net and net not in nets:
            raise ValueError(f"the board has no net called {net}")
        if net and not takes_net(c.pads[int(i)], set(LayerFlip(design.layers).copper)):
            raise ValueError(f"{name}: a pad without copper can't have a net")
    if a.get("side", c.side.value) != c.side.value and len(LayerFlip(design.layers).copper) < 2:
        raise ValueError("the board has no copper layer on the other side")


def _check_references(design: PCBDesign, changes: list[Change]) -> None:
    """A new reference must be free once all changes are made (so two parts can swap theirs)."""
    refs = {c.id: c.reference for c in design.components}
    new: list[str] = []
    for ch in changes:
        if ch.kind == ChangeKind.REMOVE_COMPONENT:
            refs.pop(ch.target.id, None)
        elif "reference" in ch.after and ch.after["reference"] != refs.get(ch.target.id):
            refs[ch.target.id] = ch.after["reference"]
            new.append(ch.after["reference"])
    used = Counter(refs.values())
    taken = next((r for r in new if used[r] > 1), None)
    if taken is not None:
        raise ValueError(f"{taken} is already used by another component")


# ------------------------------------------------------------------- apply to the model


def set_state(c: Component, s: dict[str, Any], flip: LayerFlip) -> None:
    """Put a component into state ``s``. The model's counterpart of ``via_pcb.footprint_edit``."""
    x0, y0, r0 = c.position.x, c.position.y, c.rotation
    x1, y1 = float(s.get("x", x0)), float(s.get("y", y0))
    r1 = _angle(float(s["rotation"])) if "rotation" in s else r0
    flipped = "side" in s and s["side"] != c.side
    turned = bool(_angle(r1 - r0))

    def carry(p: Point) -> Point:
        if not (turned or flipped):
            return Point(x=round(p.x + x1 - x0, 6), y=round(p.y + y1 - y0, 6))
        lx, ly = geo.rotate((p.x - x0, p.y - y0), -r0)
        x, y = geo.to_board((lx, -ly if flipped else ly), (x1, y1), r1)
        return Point(x=round(x, 6), y=round(y, 6))

    if turned or flipped or (x1, y1) != (x0, y0):
        for p in c.pads:
            p.position = carry(p.position)
            p.rotation = _angle(r1 - (p.rotation - r0) if flipped else r1 + (p.rotation - r0))
            if flipped:
                p.layers = [flip(la) for la in p.layers]
                if p.drill is not None and p.drill.offset is not None:
                    p.drill.offset = Point(x=p.drill.offset.x, y=-p.drill.offset.y)
        for g in c.graphics:
            pts = g.points
            if g.kind == "rect" and r1:  # a turned rectangle is a polygon, as the parser reports it
                (a, b) = pts
                pts, g.kind = [a, Point(x=b.x, y=a.y), b, Point(x=a.x, y=b.y)], "polygon"
            g.points = [carry(q) for q in pts]
            if flipped:
                g.layer = flip(g.layer)
        c.position, c.rotation = Point(x=x1, y=y1), r1
        if flipped:
            c.layer, c.side = flip(c.layer), Side(s["side"])
    c.locked = s.get("locked", c.locked)
    c.reference = s.get("reference", c.reference)
    c.value = s.get("value", c.value)
    for k, v in s.get("properties", {}).items():
        if v:
            c.properties[k] = v
        else:
            c.properties.pop(k, None)
    for k, on in s.get("flags", {}).items():
        if on != (k in c.attributes):
            c.attributes = [*c.attributes, k] if on else [x for x in c.attributes if x != k]
    for i, net in s.get("pad_nets", {}).items():
        c.pads[int(i)].net = net or None


def _new_component(base: Component, ch: Change, flip: LayerFlip) -> Component:
    c = base.model_copy(deep=True)
    c.id = c.uuid = ch.target.id
    for i, p in enumerate(c.pads):
        p.uuid, p.id = None, f"{c.id}/pad:{i}"
    for k in ("Sheetname", "Sheetfile"):  # a copy has no schematic symbol of its own
        c.properties.pop(k, None)
    set_state(c, ch.after, flip)
    return c


def _set_track(t: Track, a: dict[str, Any]) -> None:
    if "start" in a or "end" in a:
        t.start = Point(**a["start"]) if "start" in a else t.start
        t.end = Point(**a["end"]) if "end" in a else t.end
        t.length = round(geo.distance((t.start.x, t.start.y), (t.end.x, t.end.y)), 6)
    t.width, t.layer = float(a.get("width", t.width)), a.get("layer", t.layer)
    t.net, t.locked = a.get("net", t.net) or None, a.get("locked", t.locked)


def _set_via(v: Via, a: dict[str, Any]) -> None:
    v.position = Point(x=float(a.get("x", v.position.x)), y=float(a.get("y", v.position.y)))
    v.diameter, v.drill = float(a.get("diameter", v.diameter)), float(a.get("drill", v.drill))
    v.net, v.locked = a.get("net", v.net) or None, a.get("locked", v.locked)


def _new_track(ch: Change) -> Track:
    o = Point(x=0, y=0)
    t = Track(kind="segment", start=o, end=o, width=0, layer="", length=0, id=ch.target.id, uuid=ch.target.id)
    _set_track(t, ch.after)
    return t


def _new_via(ch: Change, copper: list[str]) -> Via:
    ends = [copper[0], copper[-1]]
    v = Via(position=Point(x=0, y=0), diameter=0, drill=0, layers=ends, id=ch.target.id, uuid=ch.target.id)
    _set_via(v, ch.after)
    return v


def _edges(components: list[Component]) -> list[Graphic]:
    """What footprints draw of the board outline: slots, or the edge under a connector."""
    return [g for c in components for g in c.graphics if g.layer == "Edge.Cuts"]


def _set_outline(d: PCBDesign, graphics: list[Graphic]) -> None:
    d.outline, _ = board_outline(graphics)


def apply(design: PCBDesign, changes: list[Change], *, copy: bool = True) -> PCBDesign:
    """A copy of ``design`` with ``changes`` applied (moves carry pads and graphics along).

    ``copy=False`` changes ``design`` itself (for callers that no longer need the original, e.g.
    export verification on very large boards)."""
    out = design.model_copy(deep=True) if copy else design
    comps = {c.id: c for c in out.components if c.id}
    part_edges = _edges(out.components)
    tracks = {t.id: t for t in out.tracks if t.id}
    vias = {v.id: v for v in out.vias if v.id}
    flip = LayerFlip(out.layers)
    # New parts copy the footprint as it is in the base revision, whatever else happens to the original.
    copied = {ch.after["copy_of"] for ch in changes if ch.kind == ChangeKind.ADD_COMPONENT}
    bases = {i: comps[i].model_copy(deep=True) for i in copied}
    gone: set[str] = set()
    for ch in changes:
        a = ch.after
        if ch.kind in _COMPONENT_KINDS and ch.kind in _STATE_KINDS:
            set_state(comps[ch.target.id], a, flip)
        elif ch.kind == ChangeKind.ADD_COMPONENT:
            out.components.append(_new_component(bases[a["copy_of"]], ch, flip))
        elif ch.kind in _REMOVES:
            gone.add(ch.target.id)
        elif ch.kind == ChangeKind.ADD_TRACK:
            out.tracks.append(_new_track(ch))
        elif ch.kind == ChangeKind.ADD_VIA:
            out.vias.append(_new_via(ch, list(flip.copper)))
        elif ch.kind in _TRACK_KINDS:
            _set_track(tracks[ch.target.id], a)
        elif ch.kind in _VIA_KINDS:
            _set_via(vias[ch.target.id], a)
        elif ch.kind == ChangeKind.SET_OUTLINE_RECT:
            x1, y1, x2, y2 = (float(a[k]) for k in ("min_x", "min_y", "max_x", "max_y"))
            g = Graphic(kind="rect", layer="Edge.Cuts", width=0.05, points=[Point(x=x1, y=y1), Point(x=x2, y=y2)])
            _set_outline(out, [g, *part_edges])
        else:
            raise UnsupportedChange(f"{ch.kind} can't be applied automatically")
    if gone:
        out.components = [c for c in out.components if c.id not in gone]
        out.tracks = [t for t in out.tracks if t.id not in gone]
        out.vias = [v for v in out.vias if v.id not in gone]
    if part_edges or _edges(out.components):  # the outline's own drawings come first, then those of the parts
        own = out.outline.graphics[: len(out.outline.graphics) - len(part_edges)]
        _set_outline(out, own + _edges(out.components))
    out.stats, out.net_stats = design_stats(
        out.layers, out.nets, out.components, out.tracks, out.vias, out.zones, out.outline,
        out.constraints.board_thickness,
    )  # fmt: skip
    return out
