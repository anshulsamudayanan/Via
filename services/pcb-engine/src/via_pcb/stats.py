"""Counts and sizes of a design, for the parser and for edits that change them."""

from __future__ import annotations

from via_pcb.models import (
    BoardOutline,
    Component,
    DesignStats,
    Layer,
    LayerKind,
    Net,
    NetStat,
    PadType,
    Side,
    Track,
    Via,
    Zone,
)


def design_stats(
    layers: list[Layer],
    nets: list[Net],
    components: list[Component],
    tracks: list[Track],
    vias: list[Via],
    zones: list[Zone],
    outline: BoardOutline,
    board_thickness: float | None,
) -> tuple[DesignStats, list[NetStat]]:
    per_net: dict[str, NetStat] = {n.name: NetStat(name=n.name) for n in nets}

    def ns(name: str | None) -> NetStat | None:
        if not name:
            return None
        if name not in per_net:
            per_net[name] = NetStat(name=name)
        return per_net[name]

    pads = [p for c in components for p in c.pads]
    copper = {la.name for la in layers if la.kind == LayerKind.COPPER}
    unconnected = 0
    for p in pads:
        s = ns(p.net)
        if s:
            s.pad_count += 1
        elif p.type != PadType.NPTH and copper.intersection(p.layers):
            unconnected += 1
    for t in tracks:
        s = ns(t.net)
        if s:
            s.track_count += 1
            s.track_length += t.length
    for v in vias:
        s = ns(v.net)
        if s:
            s.via_count += 1
    for s in per_net.values():
        s.track_length = round(s.track_length, 4)

    bbox = outline.bbox
    stats = DesignStats(
        layer_count=len(layers),
        copper_layer_count=len(copper),
        net_count=len(nets),
        component_count=len(components),
        pad_count=len(pads),
        smd_pad_count=sum(p.type == PadType.SMD for p in pads),
        through_hole_pad_count=sum(p.type == PadType.THROUGH_HOLE for p in pads),
        track_count=len(tracks),
        via_count=len(vias),
        zone_count=len(zones),
        total_track_length=round(sum(t.length for t in tracks), 4),
        board_width=round(bbox.width, 4) if bbox else None,
        board_height=round(bbox.height, 4) if bbox else None,
        board_area=outline.area,
        board_thickness=board_thickness,
        min_track_width=min((t.width for t in tracks if t.width > 0), default=None),
        min_via_drill=min((v.drill for v in vias if v.drill > 0), default=None),
        min_via_diameter=min((v.diameter for v in vias if v.diameter > 0), default=None),
        components_top=sum(c.side == Side.TOP for c in components),
        components_bottom=sum(c.side == Side.BOTTOM for c in components),
        unconnected_pad_count=unconnected,
    )
    return stats, sorted(per_net.values(), key=lambda s: s.name)
