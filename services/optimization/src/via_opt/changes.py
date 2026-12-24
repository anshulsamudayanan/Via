"""Explicit design changes: the only way VIA Optimize and VIA Studio edit a design.

A change names its target by stable id (and source UUID when known), records the value before and
after, why, and where it came from. ``apply`` produces a *new* design; the original is never mutated.
``via_opt.export`` writes supported changes into the original file (see docs/CHANGE_MANAGEMENT.md).

Studio edits are absolute: ``edit_component``, ``edit_track``, ``edit_zone`` and the like say what an object's
state *is* afterwards, not by how much it moved (``via_opt.states`` lists what each can set). A draft can
therefore be replayed, undone and merged (``collapse``) without drift. New objects bring their own
identifier, so later edits can name them.
"""

from __future__ import annotations

import re
import uuid
from collections import Counter
from enum import StrEnum
from typing import Any, Self

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from via_opt import board_objects as board
from via_opt import states
from via_opt.states import angle as _angle
from via_pcb import geometry as geo
from via_pcb.footprint_edit import V6, V8_DNP, LayerFlip, is_editable_field
from via_pcb.layer_edit import set_copper_layers, users_of, with_copper_layers
from via_pcb.models import Component, Graphic, Layer, LayerKind, Pad, PadType, PCBDesign, Point, Side, Track, Via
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
    EDIT_ZONE = "edit_zone"  # after: ZoneState
    ADD_ZONE = "add_zone"  # after: NewZone; with keepout rules it is a keep-out area
    REMOVE_ZONE = "remove_zone"  # after: {}
    FILL_ZONES = "fill_zones"  # after: {}; KiCad computes the copper of all zones (via_pcb.zone_fill)
    EDIT_GRAPHIC = "edit_graphic"  # after: GraphicState; on Edge.Cuts it is a piece of the outline
    ADD_GRAPHIC = "add_graphic"  # after: NewGraphic
    REMOVE_GRAPHIC = "remove_graphic"  # after: {}
    EDIT_TEXT = "edit_text"  # after: TextState
    ADD_TEXT = "add_text"  # after: NewText
    REMOVE_TEXT = "remove_text"  # after: {}
    EDIT_LAYER = "edit_layer"  # after: LayerState; target.id is the layer's own name, e.g. "In1.Cu"
    SET_TRACK_WIDTH = "set_track_width"  # after: {width}
    SET_TRACK_ENDS = "set_track_ends"  # after: TrackEnds
    MOVE_VIA = "move_via"  # after: {x, y}
    SET_VIA_SIZE = "set_via_size"  # after: {diameter, drill}
    SET_OUTLINE_RECT = "set_outline_rect"  # after: {min_x, min_y, max_x, max_y}
    SET_COPPER_LAYER_COUNT = "set_copper_layer_count"  # after: {count}; inner layers that go have to be empty


#: Kinds ``via_pcb.patch`` can write back into a KiCad file. Others need manual work in the EDA tool.
EXPORTABLE = set(ChangeKind)

#: Kinds that set part of an object's state, and the kind that can set all of it.
STATE_KINDS = {
    ChangeKind.MOVE_COMPONENT: ChangeKind.EDIT_COMPONENT, ChangeKind.ROTATE_COMPONENT: ChangeKind.EDIT_COMPONENT,
    ChangeKind.EDIT_COMPONENT: ChangeKind.EDIT_COMPONENT,
    ChangeKind.SET_TRACK_WIDTH: ChangeKind.EDIT_TRACK, ChangeKind.SET_TRACK_ENDS: ChangeKind.EDIT_TRACK,
    ChangeKind.EDIT_TRACK: ChangeKind.EDIT_TRACK,
    ChangeKind.MOVE_VIA: ChangeKind.EDIT_VIA, ChangeKind.SET_VIA_SIZE: ChangeKind.EDIT_VIA,
    ChangeKind.EDIT_VIA: ChangeKind.EDIT_VIA,
    **{k: k for k in (ChangeKind.EDIT_ZONE, ChangeKind.EDIT_GRAPHIC, ChangeKind.EDIT_TEXT, ChangeKind.EDIT_LAYER)},
}  # fmt: skip
ADDS = {k for k in ChangeKind if k.value.startswith("add_")}
REMOVES = {k for k in ChangeKind if k.value.startswith("remove_")}
_MAPS = {"properties", "flags", "pad_nets"}


#: What a change of each kind may set. The older kinds not listed here take what they name, unchecked.
_AFTER: dict[ChangeKind, type[BaseModel]] = {
    ChangeKind.EDIT_COMPONENT: states.ComponentState, ChangeKind.ADD_COMPONENT: states.NewComponent,
    ChangeKind.EDIT_TRACK: states.TrackState, ChangeKind.ADD_TRACK: states.NewTrack,
    ChangeKind.SET_TRACK_ENDS: states.TrackEnds, ChangeKind.EDIT_VIA: states.ViaState,
    ChangeKind.ADD_VIA: states.NewVia, ChangeKind.MOVE_VIA: states.XY,
    ChangeKind.EDIT_ZONE: states.ZoneState, ChangeKind.ADD_ZONE: states.NewZone,
    ChangeKind.EDIT_GRAPHIC: states.GraphicState, ChangeKind.ADD_GRAPHIC: states.NewGraphic,
    ChangeKind.EDIT_TEXT: states.TextState, ChangeKind.ADD_TEXT: states.NewText,
    ChangeKind.EDIT_LAYER: states.LayerState, ChangeKind.SET_COPPER_LAYER_COUNT: states.CopperCount,
    **dict.fromkeys((*REMOVES, ChangeKind.FILL_ZONES), states.After),
}  # fmt: skip


_TARGETS = "component | track | via | zone | zones | graphic | text | layer | outline | stackup"

#: Any text without NUL, which the database can't store.
STORABLE = r"^[^\x00]*$"


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: str = Field(max_length=32, pattern=STORABLE, description=_TARGETS)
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
        if self.kind in ADDS:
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
_GRAPHIC_KINDS = {k for k in ChangeKind if k.value.endswith("_graphic")}
#: There is one of each, whatever the target is called.
_OF_THE_BOARD = {ChangeKind.SET_OUTLINE_RECT, ChangeKind.SET_COPPER_LAYER_COUNT, ChangeKind.FILL_ZONES}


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
        key = (ch.kind.value, "") if ch.kind in _OF_THE_BOARD else (ch.target.kind, ch.target.id)
        old = net.get(key)
        if old is None:
            net[key] = ch.model_copy(update={"kind": STATE_KINDS.get(ch.kind, ch.kind)})
        elif old.kind in REMOVES:
            raise ValueError(f"{ch.target.name} was deleted earlier and can't be changed")
        elif ch.kind in REMOVES:
            if old.kind in ADDS:
                del net[key]
            else:
                net[key] = ch
        elif ch.kind in STATE_KINDS or (ch.kind == old.kind and ch.kind not in ADDS):
            net[key] = old.model_copy(update={"after": _merge(old.after, ch.after)})
        else:
            raise ValueError(f"{ch.target.name} is changed in two ways that can't be combined")
    return list(net.values())


def same(name: str, a: Any, b: Any) -> bool:
    """Whether ``a`` is what ``b`` sets the value called ``name`` to."""
    if name in _MAPS:
        return all(same("", (a or {}).get(k) or None, v or None) for k, v in b.items())
    if isinstance(b, dict):
        return all(same(k, (a or {}).get(k), v) for k, v in b.items())
    if isinstance(b, (list, tuple)):  # corners, layers
        return isinstance(a, (list, tuple)) and len(a) == len(b) and all(map(same, [""] * len(b), a, b))
    if isinstance(b, float) and isinstance(a, (int, float)):
        d = abs(a - b)
        return min(d, 360 - d) < 1e-6 if name == "rotation" else d < 1e-6
    return a == b


def without_noops(changes: list[Change]) -> list[Change]:
    """Drop what a change sets to the value it already has (``before`` has to be filled in)."""
    out = []
    for ch in changes:
        if ch.kind in ADDS or ch.kind in REMOVES or (ch.kind == ChangeKind.FILL_ZONES and ch.before["zones"]):
            out.append(ch)
            continue
        before: dict[str, Any] = {}
        after: dict[str, Any] = {}
        for k, v in ch.after.items():
            was = ch.before.get(k)
            if k in _MAPS:
                v = {n: x for n, x in v.items() if not same(k, was, {n: x})}
                was = {n: (was or {}).get(n) for n in v}
                if not v:
                    continue
            if not same(k, was, v):
                before[k], after[k] = was, v
        if after:
            out.append(ch.model_copy(update={"after": after, "before": before}))
    return out


#: What can be set on an object while the copper of zones around it stays the same. On all others: whether it's locked.
_BESIDE_COPPER = {"component": {"locked", "reference", "value", "properties", "flags"}, "zone": board.KEEPS_FILL}


def moves_copper(design: PCBDesign, changes: list[Change]) -> bool:
    """Whether the zones have to be filled again after ``changes``, because their copper may come out differently."""
    matters = {la.name for la in design.layers if la.kind == LayerKind.COPPER} | {board.EDGE, "Margin"}
    layer = {g.id: g.layer for g in (*design.graphics, *own_edges(design))} | {t.id: t.layer for t in design.texts}
    for ch in changes:
        noun = ch.kind.value.split("_")[1]
        if noun in {"layer", "zones"}:  # how a layer is called, or the filling itself
            continue
        if noun in {"graphic", "text"} and matters.isdisjoint((layer.get(ch.target.id), ch.after.get("layer"))):
            continue
        if not ch.after or ch.after.keys() - _BESIDE_COPPER.get(noun, {"locked"}):
            return True
    return False


def own_edges(design: PCBDesign) -> list[Graphic]:
    """The outline's drawings that belong to the board. Those of its footprints come behind them."""
    return design.outline.graphics[: len(design.outline.graphics) - len(_edges(design.components))]


def poured(design: PCBDesign, changes: list[Change]) -> set[str | None]:
    """The copper zones there are after ``changes``, by their id."""
    zones = {z.id for z in design.zones if not z.keepout}
    zones |= {ch.target.id for ch in changes if ch.kind == ChangeKind.ADD_ZONE and "keepout" not in ch.after}
    return zones - {ch.target.id for ch in changes if ch.kind == ChangeKind.REMOVE_ZONE}


def _noun(kind: ChangeKind) -> str:
    """What kind of object a change is about, for the kinds that all work alike."""
    return next(n for n in ("track", "via", "zone", "graphic", "text", "layer") if n in kind.value)


_SHOWN = {"graphic": "drawing"}
#: What inner copper layers are called that VIA adds.
_INNER = re.compile(r"In\d{1,2}\.Cu")


#: A change, and what there is to say about it.
Remark = tuple[Change, str]


def ids_on(design: PCBDesign) -> set[str | None]:
    """Of the parts, the copper and all that is drawn."""
    found = (design.components, design.tracks, design.vias, design.zones, design.texts, design.graphics)
    return {o.id for objects in (*found, own_edges(design)) for o in objects}


def resolve(design: PCBDesign, changes: list[Change], refused: list[Remark] | None = None) -> list[Change]:
    """``changes`` with ``before`` read from the design they apply to (never trusted from the caller).

    Raises ``LookupError`` or ``ValueError`` with a readable reason when one can't be applied to it. With a list for
    what is ``refused``, that change goes there with the reason, and the others are made without it."""
    comps = {c.id: c for c in design.components}
    count = next((ch.after["count"] for ch in changes if ch.kind == ChangeKind.SET_COPPER_LAYER_COUNT), None)
    layers = design.layers if count is None else with_copper_layers(design, count).layers
    known = {la.name for la in layers}
    gone = {la.name for la in design.layers} - known
    objects: dict[str, dict[str | None, Any]] = {
        "track": {t.id: t for t in design.tracks}, "via": {v.id: v for v in design.vias},
        "zone": {z.id: z for z in design.zones}, "text": {t.id: t for t in design.texts},
        "graphic": {g.id: g for g in (*design.graphics, *own_edges(design))},
        "layer": {la.name: la for la in layers},
    }  # fmt: skip
    version = int(design.source.format_version or 0) if (design.source.format_version or "").isdigit() else 0
    nets = {n.name for n in design.nets}
    taken = ids_on(design)

    def before(ch: Change) -> dict[str, Any]:
        a, tid, name = ch.after, ch.target.id, ch.target.name
        if ch.kind in ADDS and tid in taken:
            raise ValueError(f"{name} is already on the board")
        if ch.kind in _COMPONENT_KINDS:
            c = comps.get(a["copy_of"] if ch.kind == ChangeKind.ADD_COMPONENT else tid)
            if c is None:
                missing = "the part it is a copy of" if ch.kind == ChangeKind.ADD_COMPONENT else f"component {name}"
                raise LookupError(f"{missing} isn't in this revision")
            if ch.kind == ChangeKind.REMOVE_COMPONENT:
                return {**_state(c, {"x", "y", "rotation", "side", "reference", "value"}), "footprint": c.footprint}
            _check_state(design, c, a, version, nets, name)
            return {} if ch.kind == ChangeKind.ADD_COMPONENT else _state(c, set(a), a)
        if ch.kind == ChangeKind.SET_OUTLINE_RECT:
            return design.outline.bbox.model_dump() if design.outline.bbox else {}
        if ch.kind == ChangeKind.SET_COPPER_LAYER_COUNT:
            return {"count": sum(la.kind == LayerKind.COPPER for la in design.layers)}
        if ch.kind == ChangeKind.FILL_ZONES:
            return {"zones": len(poured(design, changes))}
        if ch.kind == ChangeKind.EDIT_LAYER and (tid in gone or (tid not in known and _INNER.fullmatch(tid))):
            return dict(a)  # it goes, or it came and went while editing: nothing is left to change
        noun = _noun(ch.kind)
        obj = objects[noun].get(tid)
        if obj is None and ch.kind not in ADDS:
            raise LookupError(f"{_SHOWN.get(noun, noun)} {ch.target.label or tid} isn't in this revision")
        now: dict[str, Any] = _STATES[noun](obj) if obj is not None else {}
        if ch.kind in REMOVES:
            return now
        if noun == "track" and obj is not None and obj.kind != "segment" and not {"start", "end"}.isdisjoint(a):
            raise ValueError("only straight tracks can have their ends moved")
        if noun in {"zone", "graphic"} and obj is not None:
            board.check_rounded(obj, a)
        _check_object(noun, a, now, layers, nets, version)
        return {k: now[k] for k in a if k in now}

    out = []
    for ch in changes:
        try:
            out.append(ch.model_copy(update={"before": before(ch)}))
        except (LookupError, ValueError) as exc:
            if refused is None:
                raise
            refused.append((ch, str(exc)))
            continue
        if ch.kind in ADDS:
            taken.add(ch.target.id)
    while clash := [*taken_references(design, out), *_taken_layer_names(layers, out)]:
        if refused is None:
            raise ValueError(clash[0][1])
        refused += clash
        left_out = {id(ch) for ch, _ in clash}
        out = [ch for ch in out if id(ch) not in left_out]
    if gone:  # after everything else that happens to the board
        rest = apply(design, [ch for ch in out if ch.kind != ChangeKind.SET_COPPER_LAYER_COUNT])
        if users := users_of(rest, gone):
            reason = f"{' and '.join(sorted(gone))} can't go while something is on it: {', '.join(users)}"
            if refused is None:
                raise ValueError(reason)
            fewer = [ch for ch in changes if ch.kind == ChangeKind.SET_COPPER_LAYER_COUNT]
            refused[:] = [(ch, reason) for ch in fewer]  # the layers stay, so the others are looked at once more
            return resolve(design, [ch for ch in changes if ch not in fewer], refused)
    return out


def _check_object(
    noun: str, a: dict[str, Any], now: dict[str, Any], layers: list[Layer], nets: set[str], version: int
) -> None:
    """``a`` is what a change gives an object, ``now`` what it is before that (nothing for a new one)."""
    state = {**now, **a}
    if noun in {"track", "via"}:
        copper = [la.name for la in layers if la.kind == LayerKind.COPPER]
        _check_copper(a, state, copper, nets, not now and noun == "via")
    elif noun == "zone":
        board.check_zone(a, now, layers, nets, version)
    elif noun == "graphic":
        board.check_graphic(a, state, layers, nets, version)
    elif noun == "text":
        board.check_text(a, state, layers, version)
    else:
        board.check_layer(a, state, version)


def _track_state(t: Track) -> dict[str, Any]:
    ends = {"start": {"x": t.start.x, "y": t.start.y}, "end": {"x": t.end.x, "y": t.end.y}}
    return {**ends, "width": t.width, "layer": t.layer, "net": t.net or "", "locked": t.locked}


def _via_state(v: Via) -> dict[str, Any]:
    size = {"diameter": v.diameter, "drill": v.drill}
    return {"x": v.position.x, "y": v.position.y, **size, "net": v.net or "", "locked": v.locked}


_STATES: dict[str, Any] = {
    "track": _track_state, "via": _via_state, "zone": board.zone_state, "graphic": board.graphic_state,
    "text": board.text_state, "layer": board.layer_state,
}  # fmt: skip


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


def taken_references(design: PCBDesign, changes: list[Change]) -> list[Remark]:
    """A new reference must be free once all changes are made (so two parts can swap theirs). Those that aren't."""
    refs = {c.id: c.reference for c in design.components}
    new: list[Change] = []
    for ch in changes:
        if ch.kind == ChangeKind.REMOVE_COMPONENT:
            refs.pop(ch.target.id, None)
        elif "reference" in ch.after and ch.after["reference"] != refs.get(ch.target.id):
            refs[ch.target.id] = ch.after["reference"]
            new.append(ch)
    used = Counter(refs.values())
    named = [(ch, ch.after["reference"]) for ch in new]
    return [(ch, f"{ref} is already used by another component") for ch, ref in named if used[ref] > 1]


def _taken_layer_names(layers: list[Layer], changes: list[Change]) -> list[Remark]:
    """KiCad takes a layer by its name, so no two may be called the same. The changes that would do that."""
    names = {la.name: la.user_name or la.name for la in layers}
    renames = [ch for ch in changes if ch.kind == ChangeKind.EDIT_LAYER and "user_name" in ch.after]
    new = [(ch, ch.after["user_name"] or ch.target.id) for ch in renames if ch.target.id in names]
    used = Counter({**names, **{ch.target.id: name for ch, name in new}}.values())
    return [(ch, f"{name} is already the name of another layer") for ch, name in new if used[name] > 1]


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


def apply(design: PCBDesign, changes: list[Change], *, copy: bool = True) -> PCBDesign:
    """A copy of ``design`` with ``changes`` applied (moves carry pads and graphics along).

    ``copy=False`` changes ``design`` itself (for callers that no longer need the original, e.g.
    export verification on very large boards)."""
    out = design.model_copy(deep=True) if copy else design
    flip = LayerFlip(out.layers)
    own = own_edges(out)
    had_part_edges = len(own) < len(out.outline.graphics)
    for ch in changes:  # first of all: the others may use its layers
        if ch.kind == ChangeKind.SET_COPPER_LAYER_COUNT:
            set_copper_layers(out, ch.after["count"])
    comps = {c.id: c for c in out.components if c.id}
    tracks = {t.id: t for t in out.tracks if t.id}
    vias = {v.id: v for v in out.vias if v.id}
    zones = {z.id: z for z in out.zones if z.id}
    texts = {t.id: t for t in out.texts if t.id}
    drawings = {g.id: g for g in (*out.graphics, *own) if g.id}
    version = int(out.source.format_version or 0) if (out.source.format_version or "").isdigit() else 0
    # New parts copy the footprint as it is in the base revision, whatever else happens to the original.
    copied = {ch.after["copy_of"] for ch in changes if ch.kind == ChangeKind.ADD_COMPONENT}
    bases = {i: comps[i].model_copy(deep=True) for i in copied}
    gone: set[str] = set()
    for ch in changes:
        a, tid = ch.after, ch.target.id
        if ch.kind in _COMPONENT_KINDS and ch.kind in STATE_KINDS:
            set_state(comps[tid], a, flip)
        elif ch.kind == ChangeKind.ADD_COMPONENT:
            out.components.append(_new_component(bases[a["copy_of"]], ch, flip))
        elif ch.kind in REMOVES:
            gone.add(tid)
        elif ch.kind == ChangeKind.ADD_TRACK:
            out.tracks.append(_new_track(ch))
        elif ch.kind == ChangeKind.ADD_VIA:
            out.vias.append(_new_via(ch, list(flip.copper)))
        elif ch.kind in _TRACK_KINDS:
            _set_track(tracks[tid], a)
        elif ch.kind in _VIA_KINDS:
            _set_via(vias[tid], a)
        elif ch.kind == ChangeKind.ADD_ZONE:
            out.zones.append(board.new_zone(tid, a))
        elif ch.kind == ChangeKind.EDIT_ZONE:
            board.set_zone(zones[tid], a)
        elif ch.kind == ChangeKind.ADD_TEXT:
            out.texts.append(board.new_text(tid, a))
        elif ch.kind == ChangeKind.EDIT_TEXT:
            board.set_text(texts[tid], a)
        elif ch.kind == ChangeKind.ADD_GRAPHIC:
            g = board.new_graphic(tid, a, version)
            (own if g.layer == board.EDGE else out.graphics).append(g)
        elif ch.kind == ChangeKind.EDIT_GRAPHIC:
            g = drawings[tid]
            was = g.layer
            board.set_graphic(g, a, version)
            if was != g.layer and board.EDGE in (was, g.layer):  # behind the others there, as in the file
                old, new = (own, out.graphics) if was == board.EDGE else (out.graphics, own)
                old.remove(g)
                new.append(g)
        elif ch.kind == ChangeKind.EDIT_LAYER:
            board.set_layer(next(la for la in out.layers if la.name == tid), a)
        elif ch.kind == ChangeKind.SET_OUTLINE_RECT:
            x1, y1, x2, y2 = (float(a[k]) for k in ("min_x", "min_y", "max_x", "max_y"))
            own = [Graphic(kind="rect", layer="Edge.Cuts", width=0.05, points=[Point(x=x1, y=y1), Point(x=x2, y=y2)])]
        elif ch.kind not in {ChangeKind.SET_COPPER_LAYER_COUNT, ChangeKind.FILL_ZONES}:
            raise UnsupportedChange(f"{ch.kind} can't be applied automatically")
    if gone:
        out.components = [c for c in out.components if c.id not in gone]
        out.tracks = [t for t in out.tracks if t.id not in gone]
        out.vias = [v for v in out.vias if v.id not in gone]
        out.zones = [z for z in out.zones if z.id not in gone]
        out.texts = [t for t in out.texts if t.id not in gone]
        out.graphics = [g for g in out.graphics if g.id not in gone]
        own = [g for g in own if g.id not in gone]
    part_edges = _edges(out.components)
    outlined = any(ch.kind in _GRAPHIC_KINDS or ch.kind == ChangeKind.SET_OUTLINE_RECT for ch in changes)
    if outlined or had_part_edges or part_edges:  # the board's own drawings come first, then those of the parts
        out.outline, _ = board_outline(own + part_edges)
        out.bbox = out.outline.bbox or out.bbox
    out.stats, out.net_stats = design_stats(
        out.layers, out.nets, out.components, out.tracks, out.vias, out.zones, out.outline,
        out.constraints.board_thickness,
    )  # fmt: skip
    return out
