"""Edits that were made on one revision of a board, for another one.

Somebody has edited revision 1 and not saved it when revision 2 appears. Edits are absolute and name their object by
an id that stays the same, so most of them mean the same on revision 2. ``rebase`` says which ones do, why the others
don't, and where both sides have changed the same thing: nothing is dropped or overruled without a word.
"""

from __future__ import annotations

from typing import NamedTuple

from via_opt.changes import (
    ADDS,
    REMOVES,
    STATE_KINDS,
    Change,
    ChangeKind,
    Remark,
    ids_on,
    resolve,
    same,
    taken_references,
    without_noops,
)
from via_pcb.models import PCBDesign


class Rebased(NamedTuple):
    #: What can be made on the new design. What it has already is left out.
    changes: list[Change]
    #: What can't, and why.
    refused: list[Remark]
    #: Those of ``changes`` that are worth a second look, and why.
    notes: list[Remark]


#: What values are called in a sentence, where that isn't their own name.
_CALLED = {
    "x": "position", "y": "position", "start": "ends", "end": "ends", "points": "shape", "outline": "shape",
    "holes": "shape", "pad_nets": "nets", "properties": "fields", "flags": "settings", "diameter": "size",
    "drill": "size", "user_name": "name", "count": "number of copper layers",
}  # fmt: skip


def rebase(old: PCBDesign, new: PCBDesign, changes: list[Change]) -> Rebased:
    """What becomes of ``changes`` to ``old`` (one for each object, as ``collapse`` makes them) on ``new``.

    Every value counts by itself: a part that has moved on ``new`` still gets its new value. Where ``new`` has changed
    the very same value since ``old``, the one in ``changes`` counts, with a note. A new part whose reference is taken
    by now gets the next free one, with a note. The copper of zones isn't part of it: KiCad fills them again."""
    there = ids_on(new)
    todo = []
    refused: list[Remark] = []
    for ch in changes:
        if ch.kind == ChangeKind.FILL_ZONES or (ch.kind in REMOVES and ch.target.id not in there):
            continue
        if ch.kind in STATE_KINDS and ch.kind != ChangeKind.EDIT_LAYER and ch.target.id not in there:
            refused.append((ch, "it isn't in this revision any more"))
            continue
        if ch.kind in ADDS and ch.target.id in there:  # saved from another tab in the meantime
            state = {k: v for k, v in ch.after.items() if k not in {"copy_of", "shape"}}
            ch = ch.model_copy(update={"kind": ChangeKind(ch.kind.value.replace("add_", "edit_")), "after": state})
        todo.append(ch)
    todo, notes = _renumbered(new, todo)
    unfit: list[Remark] = []
    made = without_noops(resolve(new, todo, unfit))
    was = {(ch.target.kind, ch.target.id): ch.before for ch in resolve(old, changes, [])}
    for ch in made:
        base = was.get((ch.target.kind, ch.target.id))
        if base is None or ch.kind in ADDS:
            continue
        both = [k for k, v in ch.before.items() if not same(k, base.get(k), v)]
        if both:
            what = _listed(list(dict.fromkeys(_CALLED.get(k, k.replace("_", " ")) for k in both)))
            verb = "removes it" if ch.kind in REMOVES else "replaces that"
            notes.append((ch, f"{what} changed in this revision too, and your edit {verb}"))
    return Rebased(made, refused + unfit, notes)


def _renumbered(design: PCBDesign, changes: list[Change]) -> tuple[list[Change], list[Remark]]:
    """``changes`` with the next number in the series for new parts whose reference another one has by now."""
    taken = {id(ch) for ch, _ in taken_references(design, changes) if ch.kind == ChangeKind.ADD_COMPONENT}
    used = {c.reference or "" for c in design.components} | {ch.after.get("reference", "") for ch in changes}
    out, notes = [], []
    for ch in changes:
        if id(ch) in taken:
            was = ch.after["reference"]
            series = was.rstrip("0123456789")
            numbers = [r.removeprefix(series) for r in used if r.startswith(series)]
            now = f"{series}{max((int(n) for n in numbers if n.isdecimal()), default=0) + 1}"
            used.add(now)
            target = ch.target.model_copy(update={"label": now})
            ch = ch.model_copy(update={"target": target, "after": {**ch.after, "reference": now}})
            notes.append((ch, f"it was called {was}, which another part is by now"))
        out.append(ch)
    return out, notes


def _listed(names: list[str]) -> str:
    return " and ".join(filter(None, [", ".join(names[:-1]), names[-1]]))
