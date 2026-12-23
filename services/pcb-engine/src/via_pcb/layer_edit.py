"""The board's layer table: a layer's name and type, and how many copper layers there are.

Inner copper layers are added and taken away in front of the back layer, like KiCad does it: the ones that are there
keep their name and their place. A stackup in the file follows with as little change as possible. New layers split the
last dielectric into equal parts, and removed ones give their thickness back to it, so the board stays as thick as it
is; whether a manufacturer offers such a stackup is for the designer to check.
"""

from __future__ import annotations

import re
from typing import Any

from via_pcb.footprint_edit import V6, BoardContext, Edit, after, drop, fmt, quote, span, splice
from via_pcb.models import Layer, LayerKind, PCBDesign, Side, Stackup, StackupLayer
from via_pcb.parser import SExpr, atom_spans

#: mm; what KiCad gives a new copper layer.
COPPER_THICKNESS = 0.035

_B_CU_V9 = 2  # the number of B.Cu since KiCad 9; it was 31 before


def inner_index(n: int, back: int) -> int:
    """The number of inner layer ``n`` in the layer table, given the number of the back layer."""
    return 2 * n + 2 if back == _B_CU_V9 else n


def kicad_names(layers: list[Layer]) -> dict[str, str]:
    """What KiCad calls each copper layer -> its name in this file. In KiCad 5 a designer could rename them there."""
    ends = {Side.TOP: "F.Cu", Side.BOTTOM: "B.Cu"}
    v9 = any(la.side == Side.BOTTOM and la.index == _B_CU_V9 for la in layers)
    return {
        ends.get(la.side, la.name if v9 else f"In{la.index}.Cu"): la.name
        for la in layers if la.kind == LayerKind.COPPER
    }  # fmt: skip


def split(last: StackupLayer, new: list[str]) -> list[StackupLayer]:
    """The dielectric ``last`` with copper layers called ``new`` in it, as thick as before."""
    if last.thickness is None:
        raise LookupError("the stackup doesn't say how thick its last dielectric is")
    each = round((last.thickness - COPPER_THICKNESS * len(new)) / (len(new) + 1), 6)
    if each <= 0:
        raise LookupError("the stackup's last dielectric is too thin for more copper layers; change it in KiCad first")
    number = int(last.name.split()[-1]) if last.name.split()[-1].isdigit() else 1
    out = [last.model_copy(update={"thickness": each})]
    for i, name in enumerate(new, start=1):
        kind = {"core": "prepreg", "prepreg": "core"}.get(out[-1].type, out[-1].type)
        out.append(StackupLayer(name=name, type="copper", thickness=COPPER_THICKNESS))
        out.append(last.model_copy(update={"name": f"dielectric {number + i}", "type": kind, "thickness": each}))
    return out


def set_copper_layers(design: PCBDesign, count: int) -> None:
    """Give the model ``count`` copper layers. The counterpart of ``count_edits``."""
    copper = [la for la in design.layers if la.kind == LayerKind.COPPER]
    inner = [la for la in copper if la.side == Side.INNER]
    back = next((la for la in copper if la.side == Side.BOTTOM), None)
    if back is None:
        raise LookupError("the board has no back copper layer")
    want = count - 2
    at = design.layers.index(back)
    if want > len(inner):
        new = [
            Layer(index=inner_index(n, back.index), name=f"In{n}.Cu", kind=LayerKind.COPPER, side=Side.INNER,
                  source_type="signal")
            for n in range(len(inner) + 1, want + 1)
        ]  # fmt: skip
        design.layers[at:at] = new
        if design.stackup is not None:
            i = _last_dielectric(design.stackup)
            design.stackup.layers[i : i + 1] = split(design.stackup.layers[i], [la.name for la in new])
        for c in design.components:
            for p in c.pads:  # a pad through the board is on every copper layer (KiCad: *.Cu)
                if copper[0].name in p.layers and back.name in p.layers:
                    b = p.layers.index(back.name)
                    p.layers[b:b] = [la.name for la in new]
    elif want < len(inner):
        gone = {la.name for la in inner[want:]}
        design.layers = [la for la in design.layers if la.name not in gone]
        if design.stackup is not None:
            design.stackup.layers = _joined(design.stackup.layers, gone)
        for c in design.components:
            for p in c.pads:
                p.layers = [n for n in p.layers if n not in gone]


def with_copper_layers(design: PCBDesign, count: int) -> PCBDesign:
    """The design with ``count`` copper layers, but without its parts: for looking at the layers alone."""
    out = design.model_copy(
        update={
            "layers": [la.model_copy() for la in design.layers], "components": [],
            "stackup": design.stackup.model_copy(deep=True) if design.stackup is not None else None,
        }
    )  # fmt: skip
    set_copper_layers(out, count)
    return out


def _last_dielectric(stackup: Stackup) -> int:
    copper = [i for i, la in enumerate(stackup.layers) if la.type == "copper"]
    if len(copper) < 2 or copper[-1] - copper[-2] != 2:
        raise LookupError("the stackup has several sheets above its back layer; change the layer count in KiCad")
    return copper[-1] - 1


def _joined(layers: list[StackupLayer], gone: set[str]) -> list[StackupLayer]:
    """The stackup without the copper layers ``gone``: what lay between them becomes one dielectric."""
    copper = [i for i, la in enumerate(layers) if la.type == "copper"]
    first = next((i for i in copper if layers[i].name in gone), None)
    if first is None:
        return layers
    merged = layers[first - 1 : copper[-1]]
    if first == 0 or layers[first - 1].type == "copper" or any(la.thickness is None for la in merged):
        raise LookupError("the stackup doesn't say how thick its layers are; change the layer count in KiCad")
    total = round(sum(la.thickness or 0 for la in merged), 6)
    return [*layers[: first - 1], merged[0].model_copy(update={"thickness": total}), *layers[copper[-1] :]]


def users_of(design: PCBDesign, names: set[str]) -> list[str]:
    """What still lies on these copper layers, e.g. ``["3 tracks", "1 zone"]``. Pads and vias through the board don't
    count: they lose nothing."""
    parts = [g for c in design.components for g in c.graphics]
    found = {
        "track": sum(t.layer in names for t in design.tracks),
        "via": sum(not names.isdisjoint((v.layers[0], v.layers[-1])) for v in design.vias if v.layers),
        "zone": sum(not names.isdisjoint(z.layers) for z in design.zones),
        "drawing": sum(g.layer in names for g in (*design.graphics, *parts)),
        "text": sum(t.layer in names for t in design.texts),
        "pad": sum(set(p.layers) <= names for c in design.components for p in c.pads if p.layers),
    }
    return [f"{n} {what}{'' if n == 1 else 's'}" for what, n in found.items() if n]


# ------------------------------------------------------------------------------ the file


def _entries(root: SExpr) -> dict[str, SExpr]:
    table = root.child("layers")
    if table is None:
        raise LookupError("the file has no layer table")
    return {str(n[1]): n for n in table.children() if len(n) > 1}


def _entry(ctx: BoardContext, number: int | str, name: str, kind: str, shown: str) -> str:
    ref = quote(name) if ctx.version >= V6 else name
    return f"({number} {ref} {kind}{' ' + quote(shown) if shown else ''})"


def layer_edits(ctx: BoardContext, root: SExpr, name: str, want: dict[str, Any]) -> list[Edit]:
    """Name (``user_name``, empty for none) and type of a layer."""
    entry = _entries(root).get(name)
    if entry is None:
        raise LookupError(f"the board has no layer called {name}")
    if ctx.version < V6 and "user_name" in want:
        raise LookupError("KiCad 5 names layers in every object; save the board with KiCad 6 or later first")
    number, _, *rest = (str(a) for a in entry)
    kind = want.get("type", rest[0] if rest else "user")
    shown = want.get("user_name", rest[1] if len(rest) > 1 else "")
    return [(*span(entry), _entry(ctx, number, name, kind, shown))]


def count_edits(
    ctx: BoardContext, root: SExpr, design: PCBDesign, count: int, states: dict[str, dict[str, Any]]
) -> list[Edit]:
    """The edits that give the board ``count`` copper layers. ``design`` is the board as it is; ``states`` has the
    name and type that new layers get, by the layer's own name."""
    entries = _entries(root)
    after_it = with_copper_layers(design, count)
    old, new = {la.name for la in design.layers}, {la.name for la in after_it.layers}
    front = [la.name for la in design.layers if la.kind == LayerKind.COPPER and la.side != Side.BOTTOM]
    edits: list[Edit] = [drop(ctx.text, entries[n]) for n in old - new]
    for la in after_it.layers:
        if la.name not in old:
            want = states.get(la.name, {})
            line = _entry(ctx, la.index, la.name, want.get("type", "signal"), want.get("user_name", ""))
            edits.append(after(ctx.text, entries[front[-1]], line))
    if design.stackup is not None and after_it.stackup is not None and old != new:
        edits += _stackup_edits(ctx, root, design.stackup, after_it.stackup)
    return edits


def _stackup_edits(ctx: BoardContext, root: SExpr, old: Stackup, new: Stackup) -> list[Edit]:
    """The last dielectric keeps its entry, whatever that says, and gets another thickness. New ones are copies."""
    setup = root.child("setup")
    stackup = setup.child("stackup") if setup is not None else None
    nodes = [n for n in stackup.children("layer") if n.atoms()] if stackup is not None else []
    a, b = old.layers, new.layers
    # The first dielectric that differs has another thickness. What comes behind it is new in ``b``, or gone from ``a``.
    at = next(i for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y)
    gone, added = max(0, len(a) - len(b)), max(0, len(b) - len(a))
    if any(n.has_atom("addsublayer") for n in nodes[at : at + 1 + gone]):
        raise LookupError("a dielectric of the stackup is made of several sheets; change the layer count in KiCad")
    sheet = nodes[at]
    edits = [(*span(sheet), _sheet(ctx.text, sheet, b[at]))]
    edits += [drop(ctx.text, n) for n in nodes[at + 1 : at + 1 + gone]]
    for la in b[at + 1 : at + 1 + added]:
        copper = f'(layer {quote(la.name)} (type "copper") (thickness {fmt(la.thickness or 0)}))'
        edits.append(after(ctx.text, sheet, copper if la.type == "copper" else _sheet(ctx.text, sheet, la)))
    return edits


def _sheet(text: str, node: SExpr, la: StackupLayer) -> str:
    """The entry of a dielectric with the name, type and thickness of ``la``; the rest is as in ``node``."""
    s, e = span(node)
    kind, thickness = node.child("type"), node.child("thickness")
    assert thickness is not None
    edits: list[Edit] = [(*atom_spans(text, node)[1], quote(la.name)),
                         (*atom_spans(text, thickness)[1], fmt(la.thickness or 0))]  # fmt: skip
    if kind is not None:
        edits.append((*atom_spans(text, kind)[1], quote(la.type)))
    return splice(text, edits, s, e)


def still_named(text: str, layers: set[str]) -> list[str]:
    """Those of ``layers`` that something in the file still lies on. The table and the stackup don't count, and the
    file is searched as text, so that also what VIA doesn't read is found."""
    return [n for n in sorted(layers) if re.search(rf'\(layers?\s(?:[^()]*\s)?"?{re.escape(n)}"?(?:\s[^()]*)?\)', text)]
