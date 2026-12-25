"""What a check sees: the design plus indexes built once per analysis run."""

from __future__ import annotations

from dataclasses import dataclass, field
from functools import cached_property
from typing import TYPE_CHECKING, Any, NamedTuple

from via_pcb.models import Component, Pad, PCBDesign, Point, Track, Via

if TYPE_CHECKING:
    from via_pcb.analysis.profiles import ManufacturingProfile
    from via_pcb.analysis.shapes import Grid, Hole, Shape


def _track_label(t: Track) -> str:
    kind = "Arc track" if t.kind == "arc" else "Track"
    return f"{kind} on {t.layer}{f' [{t.net}]' if t.net else ''}, {t.length:.2f} mm"


def _via_label(v: Via) -> str:
    return "Via" + (f" [{v.net}]" if v.net else "")


class Placed(NamedTuple):
    """An object at the point where KiCad says it is."""

    kind: str
    id: str
    label: str
    at: Point
    net: str | None = None
    layer: str | None = None
    length: float | None = None


@dataclass
class AnalysisContext:
    design: PCBDesign
    #: Per-run options (e.g. a manufacturing profile). Checks read only keys they own.
    options: dict[str, Any] = field(default_factory=dict)
    #: Facts a check wants recorded with its run (e.g. tool version), keyed by check id.
    notes: dict[str, dict[str, Any]] = field(default_factory=dict)

    @cached_property
    def components_by_id(self) -> dict[str, Component]:
        return {c.id: c for c in self.design.components if c.id}

    @cached_property
    def by_uuid(self) -> dict[str, tuple[str, str, str]]:
        """Source UUID -> (object kind, stable id, label) for components, pads, tracks, vias and zones."""
        out: dict[str, tuple[str, str, str]] = {}
        for c in self.design.components:
            if c.uuid and c.id:
                out.setdefault(c.uuid, ("component", c.id, c.reference or c.footprint))
            for p in c.pads:
                if p.uuid and p.id:
                    out.setdefault(p.uuid, ("pad", p.id, f"{c.reference} pad {p.number}"))
        for t in self.design.tracks:
            if t.uuid and t.id:
                out.setdefault(t.uuid, ("track", t.id, _track_label(t)))
        for v in self.design.vias:
            if v.uuid and v.id:
                out.setdefault(v.uuid, ("via", v.id, _via_label(v)))
        for z in self.design.zones:
            if z.uuid and z.id:
                out.setdefault(z.uuid, ("zone", z.id, z.name or ("Keep-out" if z.keepout else f"Zone [{z.net or ''}]")))
        return out

    @cached_property
    def pad_by_ref(self) -> dict[tuple[str, str], tuple[str, str]]:
        """(reference, pad number) -> (pad id, label), first pad wins."""
        out: dict[tuple[str, str], tuple[str, str]] = {}
        for c in self.design.components:
            for p in c.pads:
                if p.id:
                    out.setdefault((c.reference, p.number), (p.id, f"{c.reference} pad {p.number}"))
        return out

    @cached_property
    def placed(self) -> list[Placed]:
        """Tracks, vias, and the board's own drawings and texts: for tools that name an object only by where it is."""
        d = self.design
        out = [Placed("track", t.id, _track_label(t), t.start, t.net, t.layer, t.length) for t in d.tracks if t.id]
        out += [Placed("via", v.id, _via_label(v), v.position, v.net) for v in d.vias if v.id]
        for g in (*d.graphics, *d.outline.graphics):
            if g.id and g.points:
                out.append(Placed("graphic", g.id, f"Drawing on {g.layer}", g.points[0], g.net, g.layer))
        for x in d.texts:
            if x.id:
                out.append(Placed("text", x.id, f"Text \u201c{x.text[:60]}\u201d", x.position, None, x.layer))
        return out

    @cached_property
    def drawings_by_uuid(self) -> dict[str, tuple[str, str, str]]:
        """Source UUID -> (object kind, stable id, label) for the board's own drawings and texts."""
        d = self.design
        ids = {g.id: g.uuid for g in (*d.graphics, *d.outline.graphics)} | {t.id: t.uuid for t in d.texts}
        return {u: (p.kind, p.id, p.label) for p in self.placed if p.kind in {"graphic", "text"} and (u := ids[p.id])}

    @cached_property
    def by_stamp(self) -> dict[str, tuple[str, str, str]]:
        """``by_uuid`` for a KiCad 5 file, by timestamp. An object VIA added has the start of its UUID for one."""
        return {uuid.replace("-", "")[:8].upper(): hit for uuid, hit in self.by_uuid.items()}

    @cached_property
    def pads_with_component(self) -> list[tuple[Component, Pad]]:
        return [(c, p) for c in self.design.components for p in c.pads]

    @cached_property
    def copper_layers(self) -> set[str]:
        return {layer.name for layer in self.design.layers if layer.kind == "copper"}

    @cached_property
    def copper_order(self) -> list[str]:
        from via_pcb.analysis.shapes import copper_order

        return copper_order(self.design)

    @cached_property
    def shapes(self) -> list[Shape]:
        from via_pcb.analysis.shapes import copper_shapes

        return copper_shapes(self.design)

    @cached_property
    def shape_grid(self) -> Grid:
        from via_pcb.analysis.shapes import Grid

        grid = Grid(cell=2.0)
        for i, s in enumerate(self.shapes):
            grid.insert(i, s.bbox)
        return grid

    @cached_property
    def holes(self) -> list[Hole]:
        from via_pcb.analysis.shapes import holes

        return holes(self.design)

    @cached_property
    def edge_segments(self) -> list[tuple[tuple[float, float], tuple[float, float]]]:
        from via_pcb.analysis.shapes import outline_segments

        return outline_segments(self.design.outline.graphics)

    @cached_property
    def profile(self) -> ManufacturingProfile:
        from via_pcb.analysis.profiles import BUILTIN, DEFAULT_PROFILE, ManufacturingProfile

        raw = self.options.get("manufacturing_profile")
        if isinstance(raw, dict):
            return ManufacturingProfile.model_validate(raw)
        return BUILTIN[DEFAULT_PROFILE]

    def layer_label(self, name: str) -> str:
        """What the board's own tool calls a layer. In KiCad that is the model's name for it."""
        if self.design.source.format == "kicad":
            return name
        return next((la.user_name for la in self.design.layers if la.name == name and la.user_name), name)

    @property
    def kicad_file_version(self) -> int | None:
        v = self.design.source.format_version
        return int(v) if self.design.source.format == "kicad" and v and v.isdigit() else None
