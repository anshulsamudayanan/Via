"""What a model gets to see about a board with someone's unsaved edits.

It is the same kind of summary as for a stored revision, behind the same checks of access and consent
(``DatabaseContextProvider``), but its facts are those of the board as it is on that person's screen: positions,
connections, and the findings of the check they made of it. Everything here is measured by VIA. The model is also
told which optimizations VIA could compute, so that it can point to one instead of making up a change.
"""

from __future__ import annotations

import math
import uuid
from typing import Any

from sqlalchemy.orm import Session
from via_opt import Change, apply

from via_ai.context import (
    MAX_COMPONENTS,
    MAX_FINDINGS,
    MAX_NETS,
    ContextComponent,
    ContextFinding,
    ContextFocus,
    ContextLayer,
    ContextPurpose,
    ProjectContext,
)
from via_api.ai.context import DatabaseContextProvider
from via_api.errors import APIError
from via_api.models import DesignRevision
from via_api.services.analysis import _load_design
from via_api.services.draft_jobs import finding_id
from via_api.storage import StorageBackend
from via_pcb.analysis.connectivity import connectivity
from via_pcb.models import Component, PCBDesign

#: What the optimizer can do without further inputs, by objective.
OPTIMIZATIONS = {
    "placement": "Move and turn parts closer to what they connect to; can be limited to some of the parts",
    "manufacturability": "Bring vias and narrow tracks up to the manufacturing profile where the clearance allows",
    "area": "Fit a rectangular board outline to what is on the board",
    "layers": "Fewer copper layers, when some of them carry nothing",
}
#: What a part is, by the first letters of its reference: words to look for in the Learn library.
_KINDS = {
    "C": "capacitor decoupling", "R": "resistor", "L": "inductor", "U": "IC decoupling", "IC": "IC decoupling",
    "J": "connector", "P": "connector", "D": "diode", "Q": "transistor", "Y": "crystal oscillator", "F": "fuse",
}  # fmt: skip
_MANY = 40


class BoardContextProvider(DatabaseContextProvider):
    def __init__(
        self,
        db: Session,
        storage: StorageBackend,
        changes: list[Change],
        findings: list[dict[str, Any]] | None,
        proposal: dict[str, Any] | None,
        *,
        stale: bool,
    ) -> None:
        """``findings`` of the person's last check of this board, if any (``stale`` when they edited it since), and the
        ``proposal`` they ask about."""
        super().__init__(db)
        self.storage = storage
        self.changes = changes
        self.checked = findings
        self.proposal = proposal
        self.stale = stale

    def build(
        self,
        *,
        user_id: uuid.UUID,
        design_id: uuid.UUID,
        purpose: ContextPurpose,
        external: bool,
        focus: tuple[str, str] | None = None,
        run_id: uuid.UUID | None = None,
        question: str | None = None,
    ) -> ProjectContext:
        saved = super().build(user_id=user_id, design_id=design_id, purpose=purpose, external=external)
        revision = self.db.get(DesignRevision, saved.revision_id)
        assert revision is not None
        design = apply(_load_design(self.db, self.storage, revision), self.changes, copy=False)
        findings = [_finding(f) for f in self.checked or []]
        about = self._about(design, findings, focus) if focus else None
        findings.sort(key=lambda f: not _concerns(f, focus))  # those come first: what is too much goes from the end
        nets = sorted({n.name for n in design.nets if n.name}, key=str.lower)
        parts = sorted(design.components, key=lambda c: c.reference)
        left_out = {"net_names": len(nets) - MAX_NETS, "components": len(parts) - MAX_COMPONENTS,
                    "findings": len(findings) - MAX_FINDINGS}  # fmt: skip
        topic = " ".join([question or "", *_words(about)])
        return saved.model_copy(update={
            "stats": {k: v for k, v in design.stats.model_dump().items() if isinstance(v, int | float) or v is None},
            "layers": [ContextLayer(name=la.name, kind=la.kind.value, side=la.side.value) for la in design.layers],
            "net_names": nets[:MAX_NETS],
            "components": [
                ContextComponent(reference=c.reference, value=c.value, footprint=c.footprint, side=c.side.value)
                for c in parts[:MAX_COMPONENTS]
            ],
            "warnings": [*saved.warnings, *self._state()],
            "truncated": {k: v for k, v in left_out.items() if v > 0},
            "analysis_run_id": None,
            "findings": findings[:MAX_FINDINGS],
            "focus": about,
            "knowledge": self._knowledge(topic, findings if about is None else []),
            "optimizations": OPTIMIZATIONS,
        })  # fmt: skip

    def _state(self) -> list[str]:
        """What to know about the board and its findings while it is being edited."""
        out = []
        if self.changes:
            out.append("unsaved_edits: this is the board with edits that aren't saved. Its zones are filled as before.")
        if self.checked is None:
            out.append("not_checked: this board hasn't been analysed, so there are no findings to go by.")
        elif self.stale:
            out.append("old_findings: the findings are from a check made before the last edits.")
        return out

    def _about(self, design: PCBDesign, findings: list[ContextFinding], focus: tuple[str, str]) -> ContextFocus:
        kind, ident = focus
        if kind == "component":
            part = next((c for c in design.components if c.reference == ident), None)
            if part is None:
                raise APIError(404, "not_found", f"Component {ident[:50]} isn't on this board.")
            return ContextFocus(kind=kind, id=ident, details={**_part(design, part), **self._edited(part.id)})
        if kind == "net":
            if not any(n.name == ident for n in design.nets):
                raise APIError(404, "not_found", f"Net {ident[:50]} isn't on this board.")
            return ContextFocus(kind=kind, id=ident, details=_net(design, ident))
        if kind == "finding":
            full = next((f for f in self.checked or [] if _id(f) == ident), None)
            if full is None:
                raise APIError(404, "not_found", "That finding isn't kept any more. Check the board again.")
            keys = ("title", "explanation", "suggested_resolution", "source", "verification")
            return ContextFocus(kind=kind, id=ident, details={k: full.get(k) for k in keys})
        assert self.proposal is not None
        return ContextFocus(kind=kind, id=ident, details=_proposal(self.proposal))

    def _edited(self, ident: str | None) -> dict[str, list[str]]:
        made = [f"{k}: {ch.before.get(k)} -> {v}" for ch in self.changes if ch.target.id == ident
                for k, v in ch.after.items() if isinstance(v, int | float | str | bool)]  # fmt: skip
        return {"unsaved_edits": made[:_MANY]} if made else {}


def _id(finding: dict[str, Any]) -> str:
    return str(finding.get("id") or finding_id(finding["fingerprint"]))


def _finding(f: dict[str, Any]) -> ContextFinding:
    return ContextFinding(
        id=_id(f), **{k: f[k] for k in ("check_id", "rule", "severity", "source", "verification", "title")},
        description=f["description"][:1000], components=f["components"][:50], nets=f["nets"][:50],
        evidence=[f"{e['label']}: {e['value']}"[:300] for e in f["evidence"]][:12],
    )  # fmt: skip


def _concerns(f: ContextFinding, focus: tuple[str, str] | None) -> bool:
    return focus is not None and focus[1] in (f.id, *f.components, *f.nets)


def _words(focus: ContextFocus | None) -> list[str]:
    """What to look for in the Learn library: what kind of thing it is, not what it is called in this project."""
    if focus is None:
        return []
    if focus.kind == "component":
        return [_KINDS.get(focus.id.rstrip("0123456789"), "")]
    return [str(focus.details[k]) for k in ("title", "summary") if focus.details.get(k)]


def _part(design: PCBDesign, part: Component) -> dict[str, Any]:
    def away(c: Component) -> float:
        return math.dist((c.position.x, c.position.y), (part.position.x, part.position.y))

    on_net = {n.name: n.pad_count for n in design.net_stats}
    pins = [f"{p.number or 'no number'}: {f'{p.net} ({on_net.get(p.net, 0)} pads)' if p.net else 'not connected'}"
            for p in part.pads]  # fmt: skip
    near = sorted((c for c in design.components if c is not part), key=away)[:6]
    return {
        "value": part.value, "footprint": part.footprint, "side": part.side.value, "x_mm": round(part.position.x, 4),
        "y_mm": round(part.position.y, 4), "rotation_deg": part.rotation, "locked": "yes" if part.locked else "no",
        "pads": len(part.pads), "pins": pins[:_MANY],
        "nearest_parts_centre_to_centre": [f"{c.reference}: {away(c):.2f} mm" for c in near],
        "properties": [f"{k}: {v}"[:200] for k, v in sorted((part.properties or {}).items())][:20],
    }  # fmt: skip


def _net(design: PCBDesign, name: str) -> dict[str, Any]:
    tracks = [t for t in design.tracks if t.net == name]
    vias = [v for v in design.vias if v.net == name]
    zones = [z for z in design.zones if z.net == name and not z.keepout]
    on = {c.id: [p for p in c.pads if p.net == name] for c in design.components}
    parts = [c.model_copy(update={"pads": on[c.id]}) for c in design.components if on[c.id]]
    alone = design.model_copy(update={
        "components": parts, "tracks": tracks, "vias": vias, "zones": zones,
        "graphics": [g for g in design.graphics if g.net == name],
    })  # fmt: skip
    copper = connectivity(alone).get(name)
    length: dict[str, float] = {}
    for t in tracks:
        length[t.layer] = length.get(t.layer, 0.0) + t.length
    return {
        "pads": [f"{c.reference}.{p.number}" for c in parts for p in c.pads][:_MANY],
        "tracks": len(tracks), "vias": len(vias), "track_length_mm": round(sum(length.values()), 3),
        "track_length_by_layer": [f"{layer}: {mm:.2f} mm" for layer, mm in sorted(length.items())],
        "narrowest_track_mm": min((t.width for t in tracks), default=None),
        "widest_track_mm": max((t.width for t in tracks), default=None),
        "zones": [f"{z.name or 'Zone'} on {', '.join(z.layers)}" for z in zones][:_MANY],
        "missing_connections": copper.missing if copper else 0,
    }  # fmt: skip


def _proposal(c: dict[str, Any]) -> dict[str, Any]:
    checked = c["validation"]
    before, after = c["metrics_before"], c["metrics_after"]
    changes = [f"{ch['target'].get('label') or ch['target']['id']}: "
               + ", ".join(f"{k} {ch['before'].get(k)} -> {v}" for k, v in ch["after"].items())
               for ch in c["changes"]]  # fmt: skip
    return {
        "title": c["title"], "summary": c["summary"], "benefits": c["expected_benefits"], "trade_offs": c["trade_offs"],
        "metrics_before_and_after": [f"{k}: {before.get(k)} -> {v}" for k, v in after.items() if before.get(k) != v],
        "validation": checked["status"], "new_problems": [str(p)[:300] for p in checked.get("new_problems", [])][:20],
        "warnings": c["warnings"], "limitations": c["limitations"],
        "changes": changes[:_MANY], "number_of_changes": len(changes),
    }  # fmt: skip
