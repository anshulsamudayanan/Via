"""VIA's normalized, tool-agnostic PCB representation.

Every format adapter produces a :class:`PCBDesign`. Everything downstream (the
API, the web viewer, future VIA Intelligence / Optimize analyses) consumes only
this model, never vendor formats.

Conventions
-----------
* Units: millimetres for lengths, mm² for areas, degrees for angles.
* Coordinates: board space, origin as in the source tool, always +X right and
  +Y down. ``source.y_axis`` says which way Y counts in the source: with "up"
  (EAGLE, IPC-2581) the source's Y is minus the model's, which is for showing coordinates
  the way the tool does.
* All positions are *absolute* (footprint-local coordinates are resolved by the
  adapter).
* Object identity (schema 1.1+): components, pads, tracks, vias and zones, and the
  board's own drawings and texts (1.3+), carry ``uuid`` (exactly as in the source,
  ``None`` when the source has none) and ``id`` (a stable reference within the
  design: the source UUID when present, otherwise derived deterministically from the
  object's content, so re-parsing the same file gives the same ids). Designs stored
  with an older schema have ``id = None``.
* ``SCHEMA_VERSION`` follows semver: bump the minor version for additive changes
  and the major version for breaking ones. Persisted designs carry the version
  they were produced with.
"""

from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field

SCHEMA_VERSION = "1.3.0"
ENGINE_VERSION = "0.2.0"


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=False)


class Point(_Model):
    x: float
    y: float


class BoundingBox(_Model):
    min_x: float
    min_y: float
    max_x: float
    max_y: float

    @property
    def width(self) -> float:
        return self.max_x - self.min_x

    @property
    def height(self) -> float:
        return self.max_y - self.min_y


class LayerKind(StrEnum):
    COPPER = "copper"
    SILKSCREEN = "silkscreen"
    SOLDER_MASK = "solder_mask"
    SOLDER_PASTE = "solder_paste"
    ADHESIVE = "adhesive"
    FABRICATION = "fabrication"
    COURTYARD = "courtyard"
    EDGE = "edge"
    MARGIN = "margin"
    DOCUMENTATION = "documentation"
    USER = "user"


class Side(StrEnum):
    TOP = "top"
    BOTTOM = "bottom"
    INNER = "inner"
    NONE = "none"


class Layer(_Model):
    index: int = Field(description="Ordinal in the source file")
    name: str = Field(description="Canonical name, e.g. 'F.Cu'")
    kind: LayerKind
    side: Side
    source_type: str | None = Field(default=None, description="Raw type in the source, e.g. 'signal'")
    user_name: str | None = None


class Net(_Model):
    code: int
    name: str


class PadType(StrEnum):
    SMD = "smd"
    THROUGH_HOLE = "through_hole"
    NPTH = "npth"
    CONNECT = "connect"


class Drill(_Model):
    diameter: float
    slot_length: float | None = Field(default=None, description="Second dimension for oval drills")
    offset: Point | None = None


class Pad(_Model):
    number: str
    type: PadType
    shape: str = Field(
        description=(
            "circle | oval | rect | roundrect | octagon (regular, as wide as size.x; EAGLE) | trapezoid | "
            "chamfered_rect | custom"
        )
    )
    position: Point
    rotation: float = 0.0
    size: Point
    layers: list[str]
    net: str | None = None
    drill: Drill | None = None
    id: str | None = Field(default=None, description="Stable reference (schema 1.1+)")
    uuid: str | None = None
    roundrect_ratio: float | None = Field(default=None, description="Corner radius / smaller side (roundrect pads)")
    clearance: float | None = Field(default=None, description="Pad-local copper clearance override")
    solder_mask_margin: float | None = None
    solder_paste_margin: float | None = None
    solder_paste_ratio: float | None = None
    zone_connection: str | None = Field(default=None, description="inherited | none | thermal | solid | thru_hole_only")


class Graphic(_Model):
    """A drawing primitive (outline, silkscreen, courtyard...)."""

    kind: str = Field(description="line | arc | circle | rect | polygon")
    layer: str
    width: float = 0.0
    points: list[Point] = Field(
        description=(
            "line: [start, end]; arc: [start, mid, end]; circle: [center, point_on_circle]; "
            "rect: [corner, opposite_corner]; polygon: vertices"
        )
    )
    filled: bool = False
    net: str | None = Field(default=None, description="A drawing on copper can carry a net (KiCad 8+; schema 1.2+)")
    id: str | None = Field(default=None, description="Stable reference, for drawings of the board itself (schema 1.3+)")
    uuid: str | None = None
    locked: bool = False
    arcs: bool = Field(default=False, description="A polygon with rounded edges, given here as short lines (1.3+)")


class Text(_Model):
    """A text of the board itself (schema 1.3+). Texts of footprints aren't recorded."""

    text: str = Field(description="As written in the source: variables such as ${TITLE} aren't filled in")
    layer: str
    position: Point
    rotation: float = 0.0
    width: float = Field(description="Of one character")
    height: float
    thickness: float | None = Field(default=None, description="Of the pen; None when the source leaves it to the tool")
    bold: bool = False
    italic: bool = False
    align: str = Field(default="center", description="left | center | right: which part of the text is at its position")
    valign: str = Field(default="center", description="top | center | bottom")
    mirrored: bool = False
    font: str | None = Field(default=None, description="Name of an outline font; None for the tool's own stroke font")
    id: str | None = None
    uuid: str | None = None
    locked: bool = False


class Component(_Model):
    reference: str
    value: str | None = None
    footprint: str
    layer: str
    side: Side
    position: Point
    rotation: float = 0.0
    attributes: list[str] = Field(default_factory=list, description="e.g. smd, through_hole, dnp")
    properties: dict[str, str] = Field(default_factory=dict)
    pads: list[Pad] = Field(default_factory=list)
    graphics: list[Graphic] = Field(default_factory=list)
    uuid: str | None = None
    id: str | None = Field(default=None, description="Stable reference (schema 1.1+)")
    locked: bool = Field(default=False, description="Locked in the source tool (schema 1.1+)")


class Track(_Model):
    kind: str = Field(description="segment | arc")
    start: Point
    end: Point
    mid: Point | None = None
    width: float
    layer: str
    net: str | None = None
    length: float
    id: str | None = Field(default=None, description="Stable reference (schema 1.1+)")
    uuid: str | None = None
    locked: bool = False


class Via(_Model):
    position: Point
    diameter: float
    drill: float
    layers: list[str]
    net: str | None = None
    via_type: str = Field(default="through", description="through | blind | micro")
    id: str | None = Field(default=None, description="Stable reference (schema 1.1+)")
    uuid: str | None = None
    locked: bool = False


class KeepoutRules(_Model):
    """What a keep-out zone forbids. ``True`` = allowed, ``False`` = not allowed, ``None`` = not stated."""

    tracks: bool | None = None
    vias: bool | None = None
    pads: bool | None = None
    copper_pour: bool | None = None
    footprints: bool | None = None


class ZoneFill(_Model):
    """One island of a filled zone: copper that is really there, as stored in the source."""

    layer: str
    path: list[int] = Field(
        description=(
            "Its edge in units of 0.1 µm: x and y of the first corner, then the step (dx, dy) to each next one. "
            "Holes hang on the edge by a slit, so this is a single closed line."
        )
    )
    stroke: float = Field(
        default=0.0, description="Width of a round pen drawn along the edge that is copper too (KiCad 5), in mm"
    )

    @classmethod
    def of(cls, layer: str, corners: list[tuple[float, float]], stroke: float = 0.0) -> ZoneFill:
        path: list[int] = []
        px = py = 0
        for x, y in corners:
            ix, iy = round(x * 10_000), round(y * 10_000)
            path += (ix - px, iy - py)
            px, py = ix, iy
        return cls(layer=layer, path=path, stroke=stroke)

    def corners(self) -> list[tuple[float, float]]:
        out: list[tuple[float, float]] = []
        x = y = 0
        for i in range(0, len(self.path), 2):
            x += self.path[i]
            y += self.path[i + 1]
            out.append((x / 10_000, y / 10_000))
        return out


class Zone(_Model):
    net: str | None = None
    layers: list[str]
    outline: list[Point]
    area: float = Field(description="Area of the outline polygon in mm²")
    filled: bool = Field(
        default=False, description="Whether it is meant to hold copper: see ``fills`` for what is there"
    )
    keepout: bool = False
    name: str | None = None
    id: str | None = Field(default=None, description="Stable reference (schema 1.1+)")
    uuid: str | None = None
    keepout_rules: KeepoutRules | None = None
    priority: int | None = None
    clearance: float | None = Field(default=None, description="Zone-to-other-copper clearance")
    min_thickness: float | None = None
    holes: list[list[Point]] = Field(default_factory=list, description="Cut-outs of the outline (schema 1.3+)")
    arcs: bool = Field(default=False, description="Its outline has rounded edges, given here as short lines (1.3+)")
    locked: bool = False
    pad_connection: str | None = Field(
        default=None, description="thermal | solid | none | thru_hole_only: how pads of its net are joined (1.3+)"
    )
    thermal_gap: float | None = None
    thermal_bridge: float | None = Field(default=None, description="Width of the spokes of a thermal relief")
    islands: str | None = Field(
        default=None, description="always | never | below_area: which unconnected islands the fill leaves out (1.3+)"
    )
    island_area: float | None = Field(default=None, description="For below_area: the smallest island kept, in mm²")
    smoothing: str | None = Field(default=None, description="none | chamfer | fillet: how its corners are cut (1.3+)")
    smoothing_radius: float | None = None
    hatched: bool = Field(default=False, description="Filled with a grid instead of solid copper (1.3+)")
    fills: list[ZoneFill] | None = Field(
        default=None,
        description=(
            "The zone's copper; empty when it isn't filled, None when not recorded (schema < 1.2, or a format that "
            "doesn't store it, such as EAGLE's)"
        ),
    )


class BoardOutline(_Model):
    graphics: list[Graphic] = Field(default_factory=list)
    closed: bool = False
    bbox: BoundingBox | None = None
    area: float | None = Field(default=None, description="Enclosed area (mm²) when the outline is closed")


class SourceInfo(_Model):
    format: str = Field(description="Adapter id, e.g. 'kicad'")
    format_version: str | None = None
    generator: str | None = None
    generator_version: str | None = None
    filename: str | None = None
    sha256: str = Field(description="SHA-256 of the exact source bytes")
    size_bytes: int
    y_axis: str = Field(default="down", description="down | up: which way Y counts in the source")
    board_file: str | None = Field(default=None, description="Board file inside a project archive (schema 1.1+)")
    project_files: list[str] = Field(
        default_factory=list, description="Other project files used, e.g. the .kicad_pro (schema 1.1+)"
    )


class StackupLayer(_Model):
    name: str
    type: str = Field(description="As in the source, e.g. 'copper', 'core', 'prepreg', 'Top Solder Mask'")
    thickness: float | None = None
    material: str | None = None
    epsilon_r: float | None = None
    loss_tangent: float | None = None


class Stackup(_Model):
    """The board's physical layer stack, top to bottom, exactly as declared in the source.

    Absent (``None`` on the design) when the source doesn't declare one; VIA never assumes one.
    """

    layers: list[StackupLayer]
    copper_finish: str | None = None
    dielectric_constraints: bool | None = None


class NetClass(_Model):
    """A net class from the board file (KiCad 5, EAGLE) or the project file (KiCad 6+).

    KiCad takes its widths and drills as defaults for new tracks and vias, EAGLE as the least it allows."""

    name: str
    clearance: float | None = None
    track_width: float | None = None
    via_diameter: float | None = None
    via_drill: float | None = None
    nets: list[str] = Field(default_factory=list, description="Design nets in this class (resolved)")
    microvia_diameter: float | None = None
    microvia_drill: float | None = None
    diff_pair_width: float | None = None
    diff_pair_gap: float | None = None
    patterns: list[str] = Field(default_factory=list, description="Net name patterns assigned to this class")


class DesignRules(_Model):
    """Board-wide minimums in mm: from the KiCad project file (``board.design_settings.rules``) or EAGLE's own rules."""

    min_clearance: float | None = None
    min_track_width: float | None = None
    min_connection: float | None = None
    min_via_diameter: float | None = None
    min_via_annular_width: float | None = None
    min_through_hole_diameter: float | None = None
    min_hole_to_hole: float | None = None
    min_hole_clearance: float | None = None
    min_copper_edge_clearance: float | None = None
    min_silk_clearance: float | None = None
    min_microvia_diameter: float | None = None
    min_microvia_drill: float | None = None
    min_text_height: float | None = None
    min_text_thickness: float | None = None
    solder_mask_to_copper_clearance: float | None = None
    allow_blind_buried_vias: bool | None = None
    allow_microvias: bool | None = None


class RuleConstraint(_Model):
    kind: str = Field(description="e.g. clearance, track_width, hole_size")
    min: float | None = Field(default=None, description="mm; set only when the source states a unit")
    opt: float | None = None
    max: float | None = None
    raw: str = Field(description="The constraint exactly as written")


class CustomRule(_Model):
    """A custom design rule from ``.kicad_dru``. VIA records it; KiCad's DRC evaluates it."""

    name: str
    condition: str | None = None
    layer: str | None = None
    severity: str | None = None
    constraints: list[RuleConstraint] = Field(default_factory=list)


class DesignConstraints(_Model):
    """Design rules found in the source.

    Only fields actually found are set; ``None`` means "not present in this source",
    never "zero". KiCad 6+ keeps most rules in the ``.kicad_pro`` project file (and custom
    rules in ``.kicad_dru``); those are only available when a project archive is imported.
    ``rules_source`` says where the rules came from: ``board_file`` (for a KiCad board
    KiCad's defaults then apply to anything else; an EAGLE board has all its rules in
    itself) or ``project_file``.
    """

    board_thickness: float | None = None
    pad_to_mask_clearance: float | None = None
    solder_mask_min_width: float | None = None
    pad_to_paste_clearance: float | None = None
    net_classes: list[NetClass] = Field(default_factory=list)
    rules_source: str = Field(default="board_file", description="board_file | project_file (schema 1.1+)")
    rules: DesignRules | None = None
    custom_rules: list[CustomRule] = Field(default_factory=list)


class NetStat(_Model):
    name: str
    pad_count: int = 0
    track_count: int = 0
    via_count: int = 0
    track_length: float = 0.0


class DesignStats(_Model):
    layer_count: int
    copper_layer_count: int
    net_count: int
    component_count: int
    pad_count: int
    smd_pad_count: int
    through_hole_pad_count: int
    track_count: int
    via_count: int
    zone_count: int
    total_track_length: float
    board_width: float | None = None
    board_height: float | None = None
    board_area: float | None = None
    board_thickness: float | None = None
    min_track_width: float | None = None
    min_via_drill: float | None = None
    min_via_diameter: float | None = None
    components_top: int = 0
    components_bottom: int = 0
    unconnected_pad_count: int = Field(0, description="Copper pads not assigned to any net")


class ParseWarning(_Model):
    code: str
    message: str


class PCBDesign(_Model):
    schema_version: str = SCHEMA_VERSION
    engine_version: str = ENGINE_VERSION
    source: SourceInfo
    title: str | None = None
    layers: list[Layer]
    nets: list[Net]
    components: list[Component]
    tracks: list[Track]
    vias: list[Via]
    zones: list[Zone]
    graphics: list[Graphic] = Field(description="Board-level drawings, excluding the outline")
    texts: list[Text] = Field(default_factory=list, description="Board-level texts (schema 1.3+)")
    outline: BoardOutline
    constraints: DesignConstraints = Field(default_factory=DesignConstraints)
    stackup: Stackup | None = None
    bbox: BoundingBox | None = None
    stats: DesignStats
    net_stats: list[NetStat] = Field(default_factory=list)
    warnings: list[ParseWarning] = Field(default_factory=list)


__all__ = [
    "ENGINE_VERSION",
    "SCHEMA_VERSION",
    "BoardOutline",
    "BoundingBox",
    "Component",
    "CustomRule",
    "DesignConstraints",
    "DesignRules",
    "DesignStats",
    "Drill",
    "Graphic",
    "KeepoutRules",
    "Layer",
    "LayerKind",
    "Net",
    "NetClass",
    "NetStat",
    "PCBDesign",
    "Pad",
    "PadType",
    "ParseWarning",
    "Point",
    "RuleConstraint",
    "Side",
    "SourceInfo",
    "Stackup",
    "StackupLayer",
    "Text",
    "Track",
    "Via",
    "Zone",
    "ZoneFill",
]
