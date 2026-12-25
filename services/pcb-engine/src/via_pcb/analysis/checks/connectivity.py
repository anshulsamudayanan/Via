"""Connectivity checks: pads and copper that aren't joined to what they should be, or to anything."""

from __future__ import annotations

from collections.abc import Iterable

from via_pcb.analysis.connectivity import connectivity, ratsnest
from via_pcb.analysis.context import AnalysisContext
from via_pcb.analysis.findings import (
    Category,
    Evidence,
    Finding,
    ObjectKind,
    ObjectRef,
    Region,
    Severity,
    Verification,
)
from via_pcb.analysis.registry import Check
from via_pcb.models import BoundingBox, Component, Pad, PadType, Point


class PadsWithoutNetCheck(Check):
    id = "pads_without_net"
    version = "1.0.0"
    category = Category.CONNECTIVITY
    title = "Copper pads without a net"
    description = "Copper pads that aren't assigned to any net, grouped by component."

    def run(self, ctx: AnalysisContext) -> Iterable[Finding]:
        copper = ctx.copper_layers
        for comp in ctx.design.components:
            pads = [p for p in comp.pads if not p.net and p.type != PadType.NPTH and copper.intersection(p.layers)]
            if not pads:
                continue
            numbers = ", ".join(p.number or "?" for p in pads)
            xs = [p.position.x for p in pads]
            ys = [p.position.y for p in pads]
            yield Finding(
                check_id=self.id,
                rule="copper_pad_no_net",
                category=self.category,
                severity=Severity.LOW,
                title=f"{comp.reference or comp.footprint}: copper pad(s) without a net",
                description=f"{len(pads)} copper pad(s) of {comp.reference} ({comp.footprint}) have no net: {numbers}.",
                explanation=(
                    "A copper pad with no net isn't connected to anything electrically. That's often intended "
                    "(mounting holes, mechanical or unused pins), but it can also mean a missing connection or "
                    "a schematic/board mismatch. Confirm against the schematic."
                ),
                objects=[ObjectRef(kind=ObjectKind.COMPONENT, id=comp.id or comp.reference, label=comp.reference)]
                + [
                    ObjectRef(
                        kind=ObjectKind.PAD,
                        id=p.id or f"{comp.reference}/{p.number}",
                        label=f"{comp.reference} pad {p.number}",
                    )
                    for p in pads
                ],
                components=[comp.reference] if comp.reference else [],
                region=Region(
                    bbox=BoundingBox(min_x=min(xs), min_y=min(ys), max_x=max(xs), max_y=max(ys)),
                    points=[p.position for p in pads],
                    layers=sorted({layer for p in pads for layer in p.layers if layer in copper}),
                ),
                evidence=[
                    Evidence(kind="source_data", label="Pads without net", value=numbers, numeric_value=len(pads)),
                    Evidence(kind="source_data", label="Footprint", value=comp.footprint),
                ],
                suggested_resolution="If these pads should connect, assign them in the schematic and update the board.",
            ).with_fingerprint(comp.id or comp.reference, *sorted(p.number for p in pads))


class CopperIslandsCheck(Check):
    id = "copper_islands"
    version = "1.3.0"
    category = Category.CONNECTIVITY
    title = "Unrouted connections"
    description = (
        "Copper of the same net that nothing joins, by the rules KiCad uses, filled zones included. "
        "Skipped when KiCad DRC ran, whose unconnected-items check is authoritative, and when the file leaves out "
        "copper layers."
    )

    def skip_reason(self, ctx: AnalysisContext) -> str | None:
        drc = ctx.options.get("kicad_drc")
        if isinstance(drc, dict) and isinstance(drc.get("report"), dict):
            return "KiCad DRC ran; its unconnected-items results are used instead."
        if any(w.code == "outer_copper_only" for w in ctx.design.warnings):
            return "The file has only the outer copper layers, so what the inner ones connect isn't known."
        return None

    def run(self, ctx: AnalysisContext) -> Iterable[Finding]:
        pads = {p.id or f"{c.reference}/{p.number}": (c, p) for c, p in ctx.pads_with_component}
        approx_pads = {s.owner.id for s in ctx.shapes if s.approx and s.owner.kind == "pad"}
        unfilled = {z.net for z in ctx.design.zones if z.net and not z.keepout and not z.filled}
        for net, copper in sorted(connectivity(ctx.design, ctx.shapes).items()):
            if not copper.missing:
                continue
            groups = [[pads[p.owner.id] for p in g if p.owner.kind == "pad"] for g in copper.groups]
            all_pads = [cp for g in groups for cp in g]
            gaps = ratsnest(copper.groups)
            ends = [Point(x=x, y=y) for _, *line in gaps for x, y in line]
            doubt = ""
            if copper.unknown:
                doubt = " This net has a filled zone whose copper isn't stored, so all of it may be joined already."
            elif net in unfilled:
                doubt = " This net has a zone that isn't filled in this file. Filling it may join some of it."
            elif any(p.id in approx_pads for _, p in all_pads):
                doubt = " A pad of this net has a shape VIA only knows roughly, so check it in your PCB tool."
            yield Finding(
                check_id=self.id,
                rule="net_depends_on_zones" if copper.unknown else "net_not_connected",
                category=self.category,
                severity=Severity.INFO if copper.unknown else Severity.MEDIUM if doubt else Severity.HIGH,
                title=(
                    f"Net {net} depends on its zones to be connected"
                    if copper.unknown
                    else f"Net {net} isn't fully connected"
                ),
                description=(
                    f"The copper of net {net} ({len(all_pads)} pads) is in {len(groups)} separate groups; "
                    + (
                        f"VIA can't tell which of the {copper.missing} connection(s) between them its zones make."
                        if copper.unknown
                        else f"{copper.missing} connection(s) are missing."
                    )
                ),
                explanation=(
                    "Everything on one net must be joined by copper. Unjoined groups mean the board doesn't "
                    "implement the schematic connection until they're routed." + doubt
                ),
                objects=[
                    ObjectRef(kind=ObjectKind.NET, id=net, label=net),
                    *[
                        ObjectRef(kind=ObjectKind.PAD, id=p.id or "", label=f"{c.reference} pad {p.number}")
                        for c, p in all_pads[:100]
                    ],
                ],
                components=sorted({c.reference for c, _ in all_pads if c.reference}),
                nets=[net],
                region=Region(
                    bbox=BoundingBox(
                        min_x=min(p.x for p in ends),
                        min_y=min(p.y for p in ends),
                        max_x=max(p.x for p in ends),
                        max_y=max(p.y for p in ends),
                    ),
                    points=ends,
                ),
                verification=Verification.HEURISTIC if doubt else Verification.VERIFIED,
                confidence=0.4 if copper.unknown else 0.6 if doubt else 0.95,
                evidence=[
                    Evidence(
                        kind="measurement",
                        label="Copper groups",
                        value=str(len(groups)),
                        numeric_value=len(groups),
                        expected="1",
                    ),
                    Evidence(kind="measurement", label="Pads per group", value=", ".join(str(len(g)) for g in groups)),
                    Evidence(
                        kind="measurement",
                        label="Shortest missing connection",
                        value=f"{gaps[0][0]:.2f} mm",
                        numeric_value=round(gaps[0][0], 4),
                        unit="mm",
                    ),
                ],
                suggested_resolution=(
                    "Fill the zones in your PCB tool and look for airwires that are left."
                    if copper.unknown
                    else "Route the missing connections (the markers show where they are shortest)."
                ),
            ).with_fingerprint(net)


class SinglePadNetsCheck(Check):
    id = "single_pad_nets"
    version = "1.0.0"
    category = Category.CONNECTIVITY
    title = "Nets with a single pad"
    description = (
        "Nets that reach only one pad. KiCad's names for pins connected to nothing ('unconnected-…', and "
        "KiCad 5's 'Net-(REF-PadN)' on that same pad) are excluded."
    )

    def run(self, ctx: AnalysisContext) -> Iterable[Finding]:
        counts: dict[str, list[tuple[Component, Pad]]] = {}
        for comp, pad in ctx.pads_with_component:
            if pad.net:
                counts.setdefault(pad.net, []).append((comp, pad))
        kicad5 = (ctx.kicad_file_version or 0) and (ctx.kicad_file_version or 0) <= 20171130
        for net, pads in sorted(counts.items()):
            if len(pads) != 1 or net.startswith("unconnected-"):
                continue
            comp, pad = pads[0]
            if kicad5 and net in {
                f"Net-({comp.reference}-Pad{pad.number})",
                f"/Net-({comp.reference}-Pad{pad.number})",
            }:
                continue  # KiCad 5's auto name for a pin connected to nothing (KiCad 6+: "unconnected-(...)")
            yield Finding(
                check_id=self.id,
                rule="single_pad_net",
                category=self.category,
                severity=Severity.LOW,
                title=f"Net {net} reaches only one pad",
                description=f"Net {net} connects only {comp.reference} pad {pad.number}.",
                explanation=(
                    "A net with one pad connects nothing. It's often a test point or a deliberately unused "
                    "signal, but it can also be a missing connection in the schematic."
                ),
                objects=[
                    ObjectRef(kind=ObjectKind.NET, id=net, label=net),
                    ObjectRef(kind=ObjectKind.PAD, id=pad.id or "", label=f"{comp.reference} pad {pad.number}"),
                ],
                components=[comp.reference] if comp.reference else [],
                nets=[net],
                region=Region(
                    bbox=BoundingBox(
                        min_x=pad.position.x, min_y=pad.position.y, max_x=pad.position.x, max_y=pad.position.y
                    ),
                    points=[pad.position],
                ),
                evidence=[Evidence(kind="source_data", label="Pads on net", value="1", numeric_value=1)],
                suggested_resolution="Check the schematic; connect it or mark the pin as not connected.",
            ).with_fingerprint(net)


class CopperLayerUsageCheck(Check):
    id = "copper_layer_usage"
    version = "1.0.0"
    category = Category.ROUTING
    title = "Copper layer usage"
    description = "Copper layers with no tracks, zones or SMD pads (only through-hole pads and vias pass through)."

    def run(self, ctx: AnalysisContext) -> Iterable[Finding]:
        stats: dict[str, dict[str, float]] = {
            name: {"tracks": 0, "track_length_mm": 0.0, "zones": 0, "smd_pads": 0} for name in ctx.copper_order
        }
        for t in ctx.design.tracks:
            if t.layer in stats:
                stats[t.layer]["tracks"] += 1
                stats[t.layer]["track_length_mm"] += t.length
        for z in ctx.design.zones:
            if not z.keepout:
                for layer in z.layers:
                    if layer in stats:
                        stats[layer]["zones"] += 1
        for _, p in ctx.pads_with_component:
            if p.type in (PadType.SMD, PadType.CONNECT):
                for layer in p.layers:
                    if layer in stats:
                        stats[layer]["smd_pads"] += 1
        ctx.notes[self.id] = {k: {**v, "track_length_mm": round(v["track_length_mm"], 1)} for k, v in stats.items()}
        for name, s in stats.items():
            if s["tracks"] == 0 and s["zones"] == 0 and s["smd_pads"] == 0:
                yield Finding(
                    check_id=self.id,
                    rule="copper_layer_unused",
                    category=self.category,
                    severity=Severity.INFO,
                    title=f"{name} carries no routing",
                    description=(
                        f"Copper layer {name} has no tracks, zones or SMD pads; only through-hole pads and vias "
                        "pass through it."
                    ),
                    explanation=(
                        "An unused copper layer adds cost without adding routing. It may be intentional "
                        "(stackup symmetry, a future plane), or a chance to reduce the layer count."
                    ),
                    objects=[ObjectRef(kind=ObjectKind.LAYER, id=name, label=name)],
                    evidence=[
                        Evidence(kind="measurement", label="Tracks", value="0", numeric_value=0),
                        Evidence(kind="measurement", label="Zones", value="0", numeric_value=0),
                        Evidence(kind="measurement", label="SMD pads", value="0", numeric_value=0),
                    ],
                ).with_fingerprint(name)
