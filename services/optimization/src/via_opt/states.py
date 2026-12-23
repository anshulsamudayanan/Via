"""What a change may set on each kind of object, with the limits that need no board to check them.

States are absolute: they say what an object *is* afterwards. ``via_opt.changes`` puts them into changes and
checks them against the design; ``via_pcb`` writes them into the file.
"""

from __future__ import annotations

import unicodedata
from typing import Annotated, ClassVar, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StringConstraints,
    model_validator,
)

#: Corners of one outline, cut-out or polygon. Imported shapes have a few thousand at most.
MAX_CORNERS = 5_000


def angle(deg: float) -> float:
    return round(deg % 360, 6) % 360


def _printable(s: str) -> str:
    if any(unicodedata.category(c) in {"Cc", "Cs", "Zl", "Zp"} for c in s.replace("\n", "")):
        raise ValueError("must not have control characters")
    return s


def _one_line(s: str) -> str:
    if "\n" in s:
        raise ValueError("must be a single line")
    return _printable(s)


Coord = Annotated[float, Field(strict=True, ge=-2000, le=2000, allow_inf_nan=False)]
#: Track widths, via diameters and drills, the size of a character.
Size = Annotated[float, Field(strict=True, ge=0.001, le=100, allow_inf_nan=False)]
#: What may also be nothing: a clearance, a radius, the line of a filled shape.
Length = Annotated[float, Field(strict=True, ge=0, le=100, allow_inf_nan=False)]
Area = Annotated[float, Field(strict=True, ge=0, le=1_000_000, allow_inf_nan=False)]
Angle = Annotated[float, Field(strict=True, ge=-360, le=360, allow_inf_nan=False), AfterValidator(angle)]
Line = Annotated[str, StringConstraints(max_length=2000), AfterValidator(_one_line)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128), AfterValidator(_one_line)]
Lines = Annotated[str, StringConstraints(min_length=1, max_length=2000), AfterValidator(_printable)]
PadIndex = Annotated[str, StringConstraints(pattern=r"^\d{1,5}$")]
Corner = tuple[Coord, Coord]
Ring = Annotated[list[Corner], Field(min_length=3, max_length=MAX_CORNERS)]


class After(BaseModel):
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


# ------------------------------------------------------------------------------- parts


class ComponentState(After):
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


# ------------------------------------------------------------------------------ copper


class TrackEnds(After):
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


class ViaState(After):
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


class Rules(BaseModel):
    """What a keep-out area lets in. True: allowed."""

    model_config = ConfigDict(extra="forbid")

    tracks: StrictBool
    vias: StrictBool
    pads: StrictBool
    copper_pour: StrictBool
    footprints: StrictBool


class ZoneState(After):
    outline: Ring | None = None
    holes: Annotated[list[Ring], Field(max_length=200)] | None = None
    #: Net name; empty for none.
    net: Line | None = None
    layers: Annotated[list[Name], Field(min_length=1, max_length=64)] | None = None
    #: Empty for none.
    name: Line | None = None
    locked: StrictBool | None = None
    #: The zone with the higher one is filled first.
    priority: Annotated[StrictInt, Field(ge=0, le=10_000)] | None = None
    clearance: Length | None = None
    min_thickness: Annotated[Size, Field(ge=0.025)] | None = None
    pad_connection: Literal["thermal", "solid", "none", "thru_hole_only"] | None = None
    thermal_gap: Length | None = None
    thermal_bridge: Length | None = None
    islands: Literal["always", "never", "below_area"] | None = None
    island_area: Area | None = None
    smoothing: Literal["none", "chamfer", "fillet"] | None = None
    smoothing_radius: Length | None = None
    #: Only a keep-out area has these; they make a new zone one.
    keepout: Rules | None = None


class NewZone(ZoneState):
    needs = {"outline", "layers"}


# --------------------------------------------------------------------- drawings and texts


class GraphicState(After):
    """A drawing, on Edge.Cuts a piece of the board outline. ``points`` as in ``via_pcb.models.Graphic``."""

    points: Annotated[list[Corner], Field(min_length=2, max_length=MAX_CORNERS)] | None = None
    #: 0 only for a filled shape.
    width: Length | None = None
    layer: Name | None = None
    filled: StrictBool | None = None
    #: Net name for a drawing on copper; empty for none.
    net: Line | None = None
    locked: StrictBool | None = None


class NewGraphic(GraphicState):
    needs = {"points", "width", "layer"}

    shape: Literal["line", "arc", "circle", "rect", "polygon"]


class TextState(After):
    text: Lines | None = None
    x: Coord | None = None
    y: Coord | None = None
    rotation: Angle | None = None
    layer: Name | None = None
    #: Of one character.
    width: Size | None = None
    height: Size | None = None
    thickness: Size | None = None
    bold: StrictBool | None = None
    italic: StrictBool | None = None
    align: Literal["left", "center", "right"] | None = None
    valign: Literal["top", "center", "bottom"] | None = None
    mirrored: StrictBool | None = None
    locked: StrictBool | None = None


class NewText(TextState):
    needs = {"text", "x", "y", "layer", "width", "height", "thickness"}


# ------------------------------------------------------------------------------ layers


#: Not in the name of a layer, which becomes part of file names: KiCad's own rule.
_NOT_IN_LAYER_NAMES = set('*?\\/:"<>|%')


def _layer_name(s: str) -> str:
    if s == "signal" or not _NOT_IN_LAYER_NAMES.isdisjoint(s):
        raise ValueError(f"can't be 'signal' or have one of {' '.join(sorted(_NOT_IN_LAYER_NAMES))} in it")
    return s


class LayerState(After):
    #: Shown instead of the layer's own name; empty for none.
    user_name: Annotated[Line, StringConstraints(max_length=64), AfterValidator(_layer_name)] | None = None
    type: Literal["signal", "power", "mixed", "jumper"] | None = None


class CopperCount(After):
    needs = {"count"}

    count: Annotated[StrictInt, Field(ge=2, le=32, multiple_of=2)] | None = None
