"""Two people edit the same real board. One saves; the other's unsaved edits have to mean the same on the new board.

That needs every object to keep its identity while VIA writes and reads the file, which is what this checks. The
rules themselves are tested in ``tests/unit/optimization/test_rebase.py``.
"""

from __future__ import annotations

import pytest
from via_opt import collapse, rebase, resolve, without_noops
from via_opt.changes import Change, ChangeKind, ids_on

from tests.engineering.test_component_editing import HERE, REAL, change, export, parse
from via_pcb.models import PCBDesign


def edits(d: PCBDesign, turn: int) -> list[Change]:
    """Something about every second object of each kind: ``turn`` says which half."""
    out = []
    for kind, objects in (("component", d.components), ("track", d.tracks), ("via", d.vias), ("zone", d.zones),
                          ("graphic", d.graphics), ("text", d.texts)):  # fmt: skip
        for i, o in enumerate(objects):
            if i % 2 != turn:
                continue
            after: dict = {
                "component": lambda o: {"x": round(o.position.x + 1.27, 6)},
                "track": lambda o: {"width": o.width + 0.05},
                "via": lambda o: {"diameter": o.diameter + 0.05},
                "zone": lambda o: {"min_thickness": o.min_thickness + 0.05},
                "graphic": lambda o: {"width": o.width + 0.05},
                "text": lambda o: {"x": round(o.position.x + 1, 6)},
            }[kind](o)
            out.append(change(ChangeKind(f"edit_{kind}"), o.id, after, kind))
    return collapse(out)


@pytest.mark.parametrize("name", [n for n in REAL if not n.startswith(("video_6", "video_7", "video_8"))])
def test_unsaved_edits_mean_the_same_on_the_board_that_another_person_saved(name):
    path = HERE / "real" / name
    if not path.exists():
        pytest.skip(f"{name} not downloaded: run `python scripts/fetch_real_fixtures.py`")
    data = path.read_bytes()
    old = parse(data)
    theirs, mine = edits(old, 0), edits(old, 1)
    new = parse(export(data, *resolve(old, theirs)))
    assert rebase(old, new, mine) == (without_noops(resolve(old, mine)), [], [])
    # What the others have done is there. KiCad 5 gives most tracks and drawings no identity, so a changed one counts
    # as another object, and an edit to it is refused rather than made on something else.
    made, refused, notes = rebase(old, new, theirs)
    there = ids_on(new)
    assert (made, notes) == ([], [])
    assert [c.target.id for c, _ in refused] == [c.target.id for c in theirs if c.target.id not in there]
    if "_5." not in name:
        assert refused == []
