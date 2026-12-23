"""Mapping a real KiCad 9 DRC report onto VIA findings.

`fixtures/via_reference_v8.kicad_drc.json` is KiCad 9.0.6's actual report for our hand-authored
reference board (which genuinely has shorts and clearance errors).
"""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

import pytest

from via_pcb import parse_pcb
from via_pcb.analysis import CheckStatus, Severity, Source, Verification, default_engine

FIXTURES = Path(__file__).parent / "fixtures"
REPORT = json.loads((FIXTURES / "via_reference_v8.kicad_drc.json").read_text())


@pytest.fixture(scope="module")
def design():
    return parse_pcb(FIXTURES / "via_reference_v8.kicad_pcb")


def run(design, rules="defaults", report=REPORT):
    drc = {"report": report, "rules": rules, "kicad_version": "9.0.6", "duration_seconds": 1.2}
    return default_engine().run(design, options={"kicad_drc": drc}, only={"kicad_drc"})


def test_every_violation_becomes_a_finding_except_environment_checks(design):
    result = run(design)
    (check,) = result.checks
    assert check.status == CheckStatus.OK
    assert Counter(f.rule for f in result.findings) == {
        "clearance": 6, "solder_mask_bridge": 4, "hole_clearance": 3, "shorting_items": 2,
    }  # fmt: skip
    assert check.details["suppressed_environment_checks"] == 4  # lib_footprint_issues
    assert check.details["kicad_version"] == "9.0.6" and check.details["kicad_violations"] == 19
    assert all(f.source == Source.KICAD_DRC for f in result.findings)


def test_shorts_are_critical_and_mapped_to_exact_objects(design):
    shorts = [f for f in run(design).findings if f.rule == "shorting_items"]
    assert {f.severity for f in shorts} == {Severity.CRITICAL}
    c1 = next(c for c in design.components if c.reference == "C1")
    pad2 = next(p for p in c1.pads if p.number == "2")
    arc = next(t for t in design.tracks if t.uuid == "a1f0b6a4-0000-4000-8000-0000000000c6")
    seg = next(t for t in design.tracks if t.uuid == "a1f0b6a4-0000-4000-8000-0000000000c7")
    ids = sorted(tuple(sorted(o.id for o in f.objects)) for f in shorts)
    assert ids == sorted([tuple(sorted((pad2.id, arc.id))), tuple(sorted((pad2.id, seg.id)))])
    for f in shorts:
        assert f.components == ["C1"] and f.nets == ["GND", "SIG"]
        assert (120.0, 114.225) in {(p.x, p.y) for p in f.region.points}
        assert "Items shorting two nets" in f.evidence[0].value
    assert len({f.fingerprint for f in shorts}) == 2
    assert {o.label for f in shorts for o in f.objects if o.kind == "track"} == {
        "Arc track on B.Cu [SIG], 3.14 mm", "Track on B.Cu [SIG], 1.77 mm",
    }  # fmt: skip


def test_default_rules_are_heuristic_and_say_so(design):
    f = run(design, rules="defaults").findings[0]
    assert f.verification == Verification.HEURISTIC and f.confidence == 0.6
    assert "default rules" in f.explanation
    assert {e.label: e.value for e in f.evidence}["Rules"] == "KiCad default rules (no .kicad_pro)"


def test_project_rules_are_verified(design):
    f = run(design, rules="project_file").findings[0]
    assert f.verification == Verification.VERIFIED and f.confidence == 1.0
    assert "default rules" not in f.explanation


def test_fingerprints_are_stable_and_unique(design):
    a, b = run(design).findings, run(design).findings
    assert [f.fingerprint for f in a] == [f.fingerprint for f in b]
    assert len({f.fingerprint for f in a}) == len(a)


def test_items_without_uuids_are_found_by_what_kicad_says_about_them(design):
    """KiCad 5 stores hardly any UUIDs, so KiCad makes them up: then the description and the position tell."""
    report = json.loads(json.dumps(REPORT))
    for v in report["violations"]:
        for item in v["items"]:
            item["uuid"] = "ffffffff-ffff-4fff-8fff-ffffffffffff"  # unknown to VIA
    named = {tuple(e.value for e in f.evidence): f for f in run(design).findings}
    blind = run(design, report=report).findings
    found = 0
    for f in blind:
        objects = {o.id for o in f.objects}
        assert objects <= {o.id for o in named[tuple(e.value for e in f.evidence)].objects}  # never another one
        found += len(objects)
    assert found == 16
    # What stays open is what KiCad's words don't settle: an arc is said to be at its centre, a zone at a corner.
    shorts = [sorted(o.kind.value for o in f.objects) for f in blind if f.rule == "shorting_items"]
    assert sorted(shorts) == [["pad"], ["pad", "track"]]


def item(description: str, x: float, y: float, uuid: str = "ffffffff-ffff-4fff-8fff-ffffffffffff") -> dict:
    return {"description": description, "pos": {"x": x, "y": y}, "uuid": uuid}


def violations(*items: dict) -> dict:
    return {"violations": [{"type": "clearance", "severity": "error", "description": "d", "items": [i]} for i in items]}


def test_a_kicad_5_board_gets_objects_too():
    """The items are written as KiCad 9.0.6 words them; those of the tracks and R1 are from its report on this file."""
    old = parse_pcb(FIXTURES / "via_legacy_v5.kicad_pcb")
    gnd, line = old.tracks[0], old.outline.graphics[0]
    pad1 = old.components[0].pads[0]
    cases = [
        (item("Track [GND] on B.Cu, length 10.0000 mm", 10.0, 10.0), ("track", gnd.id)),
        (item("Track [GND] on B.Cu, length 9.0000 mm", 10.0, 10.0), None),  # not that long
        (item("Track [SIG] on B.Cu, length 10.0000 mm", 10.0, 10.0), None),  # another net
        (item("PTH pad 1 [GND] of R1", 10.0, 10.0), ("pad", pad1.id)),
        (item("Reference field of R1", 12.0, 8.0), ("component", "5F000001")),
        (item("Footprint R1", 10.0, 10.0, "00000000-0000-0000-0000-00005f000001"), ("component", "5F000001")),
        (item("Segment on Edge.Cuts", 0.0, 0.0), ("graphic", line.id)),
        (item("Arc on Edge.Cuts", 35.0, 5.0), ("outline", "Edge.Cuts")),  # KiCad gives its centre
        (item("Segment on F.SilkS", 0.0, 0.0), None),
        (item("Zone [GND] on B.Cu, priority 0", 1.0, 1.0), None),
    ]
    findings = {f.evidence[-1].value: f for f in run(old, report=violations(*(i for i, _ in cases))).findings}
    got = [findings[f"{i['description']} at ({i['pos']['x']:g}, {i['pos']['y']:g}) mm"].objects for i, _ in cases]
    assert [(o[0].kind.value, o[0].id) if o else None for o in got] == [want for _, want in cases]
    assert findings["PTH pad 1 [GND] of R1 at (10, 10) mm"].components == ["R1"]


def test_an_object_added_to_a_kicad_5_board_is_known_by_its_timestamp():
    """VIA writes the first eight digits of its UUID, and KiCad reports those behind zeros."""
    old = parse_pcb(FIXTURES / "via_legacy_v5.kicad_pcb")
    old.tracks[0].id = old.tracks[0].uuid = "aabbccdd-0000-4000-8000-000000000000"
    stamped = item("Zone [GND] on B.Cu, priority 0", 1.0, 1.0, "00000000-0000-0000-0000-0000aabbccdd")
    (finding,) = run(old, report=violations(stamped)).findings
    assert [o.id for o in finding.objects] == [old.tracks[0].uuid]


def test_drawings_and_texts_of_the_board_are_objects_too(design):
    text = design.texts[0]
    here = item(f"PCB Text '{text.text}' on {text.layer}", text.position.x, text.position.y, text.uuid)
    (finding,) = run(design, report=violations(here)).findings
    (found,) = finding.objects
    assert (found.kind.value, found.id, found.label) == ("text", text.id, f"Text \u201c{text.text}\u201d")


@pytest.mark.parametrize(
    ("drc", "reason"),
    [
        (None, "wasn't run"),
        ({"error": "The KiCad service couldn't be reached."}, "couldn't run: The KiCad service couldn't be reached."),
        ({"rules": "defaults"}, "no report"),
    ],
)
def test_skipped_with_the_reason(design, drc, reason):
    options = {} if drc is None else {"kicad_drc": drc}
    (check,) = default_engine().run(design, options=options, only={"kicad_drc"}).checks
    assert check.status == CheckStatus.SKIPPED and reason in check.message


def test_clean_report_gives_no_findings(design):
    clean = {**REPORT, "violations": [v for v in REPORT["violations"] if v["type"].startswith("lib_")]}
    assert run(design, report=clean).findings == []
