"""What every adapter does the same way: collected warnings, numbers in XML files, holes without a part, stable ids,
and the outline and size of the board."""

from __future__ import annotations

import hashlib
import re
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable

from via_pcb import geometry as geo
from via_pcb.models import (
    BoardOutline,
    BoundingBox,
    Component,
    Graphic,
    Pad,
    ParseWarning,
    Point,
    Side,
    Text,
    Track,
    Via,
    Zone,
)
from via_pcb.outline import board_outline, bounding_box
from via_pcb.parser import XMLNode

#: Warnings with the same code that are written out; the rest are counted.
_SAME = 5
_NUMBER = re.compile(r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")
#: No board is a kilometre long; what is beyond that can't be measured or drawn.
FAR = 1e6


class InvalidObjectError(ValueError):
    """An object that can't be read; it is left out and named in a warning."""


def as_number(raw: str) -> float | None:
    """A decimal number of a size that can be drawn; None for anything else ("nan" and "1_000" too)."""
    raw = raw.strip()
    return float(raw) if _NUMBER.match(raw) and abs(float(raw)) < FAR else None


def number(node: XMLNode, name: str, default: float | None = None) -> float:
    """A numeric attribute; without a default it has to be there."""
    raw = node.attrs.get(name)
    if raw is None and default is not None:
        return default
    if raw is None:
        raise InvalidObjectError(f"no '{name}'")
    if (value := as_number(raw)) is None:
        raise InvalidObjectError(f"'{name}' is '{raw[:40]}'")
    return value


class WarningLog:
    def __init__(self) -> None:
        self.warnings: list[ParseWarning] = []
        self._warned: dict[str, int] = defaultdict(int)

    def warn(self, code: str, message: str) -> None:
        # Collapse repeated warnings so a broken file cannot produce megabytes of them.
        self._warned[code] += 1
        if self._warned[code] <= _SAME:
            self.warnings.append(ParseWarning(code=code, message=message))

    def attempt(self, node: XMLNode, make: Callable[[XMLNode], object]) -> None:
        """Read one object. When it can't be read it is left out, and a warning says where it is and why."""
        try:
            make(node)
        except InvalidObjectError as exc:
            self.warn("invalid_object", f"Line {node.line}: a {node.tag} was skipped, {exc}")

    def finish_warnings(self) -> None:
        for code, count in self._warned.items():
            if count > _SAME:
                message = f"{count - _SAME} more '{code}' warnings suppressed"
                self.warnings.append(ParseWarning(code=code, message=message))

    def not_shown(self, unread: Counter[str]) -> None:
        """Nothing is left out silently: name what the file has beyond what the model holds."""
        if not unread:
            return
        names = [f"{n} {what}{'' if n == 1 else 'es' if what.endswith('x') else 's'}" for what, n in unread.items()]
        listed = " and ".join(filter(None, [", ".join(names[:-1]), names[-1]]))
        stay, are = ("stays", "isn't") if sum(unread.values()) == 1 else ("stay", "aren't")
        self.warn("not_shown", f"{listed} {stay} in the file but {are} shown")


def point(v: geo.Vec) -> Point:
    return Point(x=round(v[0], 6), y=round(v[1], 6))


def angle(deg: float) -> float:
    """Normalize an angle to [0, 360)."""
    a = round(deg % 360.0, 6)
    return 0.0 if a in (0.0, 360.0) else a


def add_loose_holes(pads: Iterable[Pad], components: list[Component], log: WarningLog) -> None:
    """Holes of the board itself. The model has holes only in parts, so each is one that nobody buys or places."""
    taken = {c.reference for c in components}
    number = made = 0
    for pad in pads:
        number += 1
        while f"HOLE{number}" in taken:
            number += 1
        made += 1
        components.append(
            Component(
                reference=f"HOLE{number}",
                footprint="Hole",
                layer="F.Cu",
                side=Side.TOP,
                position=pad.position,
                attributes=["board_only", "exclude_from_bom", "exclude_from_pos_files"],
                pads=[pad],
            )
        )
    if made == 1:
        log.warn("board_holes", f"1 hole that isn't in a part is listed as HOLE{number}")
    elif made:
        log.warn("board_holes", f"{made} holes that aren't in a part are listed as HOLE1, HOLE2 and so on")


def outline_of(graphics: list[Graphic], log: WarningLog, where: str) -> BoardOutline:
    outline, open_chains = board_outline(graphics)
    if not graphics:
        log.warn("missing_outline", f"No board outline found on {where}")
    elif not outline.closed:
        log.warn("open_outline", f"Board outline is not closed ({open_chains} open chain(s)); area not computed")
    return outline


def content_bbox(
    components: list[Component], tracks: list[Track], vias: list[Via], graphics: list[Graphic]
) -> BoundingBox | None:
    """What a board without an outline covers."""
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
