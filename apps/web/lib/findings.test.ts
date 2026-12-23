import { describe, expect, it } from "vitest";

import { describeChange, findingHighlight, formatDelta, formatMetric, severityTone } from "./findings";

describe("finding helpers", () => {
  it("maps severities to tones", () => {
    expect(["critical", "high", "medium", "low", "info"].map((s) => severityTone(s as never))).toEqual(["danger", "danger", "warning", "neutral", "neutral"]);
  });

  it("builds a board highlight from a finding", () => {
    const bbox = { min_x: 1, min_y: 2, max_x: 3, max_y: 4 };
    const h = findingHighlight({ severity: "high", components: ["C1"], nets: ["GND", "SIG"], region: { bbox, points: [{ x: 2, y: 3 }], layers: ["F.Cu"] } });
    expect(h).toEqual({ references: ["C1"], nets: ["GND", "SIG"], regions: [{ bbox, severity: "high", points: [{ x: 2, y: 3 }] }], focus: true });
    expect(findingHighlight({ severity: "low", components: [], nets: [], region: null }).regions).toEqual([]);
  });

  it("formats metric values and deltas with units (lower is better)", () => {
    expect(formatDelta("board_area_mm2", -300)).toBe("−300 mm²");
    expect(formatDelta("manufacturing_issues", 2)).toBe("+2");
    expect(formatDelta("ratsnest_mm", 0)).toBe("0");
    expect(formatDelta("ratsnest_mm", null)).toBe("–");
    expect(formatMetric("board_area_mm2", 1200.04)).toBe("1200 mm²");
    expect(formatMetric("ratsnest_mm", 12.34567)).toBe("12.346 mm");
  });

  it("describes changes as before → after", () => {
    expect(describeChange("move_component", { x: 15, y: 5 }, { x: 18, y: 5 })).toBe("(15, 5) → (18, 5) mm");
    expect(describeChange("set_track_width", { width: 0.1 }, { width: 0.25 })).toBe("0.1 → 0.25 mm");
    expect(describeChange("set_via_size", { diameter: 0.6, drill: 0.3 }, { diameter: 0.8, drill: 0.4 })).toBe("⌀0.6/0.3 → ⌀0.8/0.4 mm");
    expect(describeChange("set_outline_rect", {}, { min_x: 0, min_y: 0, max_x: 30, max_y: 20 })).toBe("30 × 20 mm");
    expect(describeChange("rotate_component", { rotation: 0 }, { rotation: 90 })).toBe("0° → 90°");
    expect(describeChange("move_component", { x: 150.02, y: 5 }, { x: 150.03, y: 5 })).toBe("(150.02, 5) → (150.03, 5) mm");
  });

  it("describes what was edited in Studio", () => {
    const before = { x: 5, locked: false, value: "10k", properties: { MPN: null }, pad_nets: { "0": "GND" } };
    const after = { x: 9, locked: true, value: "4k7", properties: { MPN: "RC0603" }, pad_nets: { "0": null } };
    expect(describeChange("edit_component", before, after)).toBe("x 5 → 9 · locked no → yes · value 10k → 4k7 · MPN none → RC0603 · pad 1 GND → none");
    expect(describeChange("edit_component", { side: "top", flags: { dnp: false } }, { side: "bottom", flags: { dnp: true } })).toBe("side top → bottom · dnp no → yes");
    expect(describeChange("set_track_ends", { start: { x: 5, y: 5 } }, { start: { x: 6, y: 5.5 } })).toBe("start (5, 5) → (6, 5.5)");
    expect(describeChange("add_component", {}, { copy_of: "u1", x: 8, y: 12, side: "bottom" })).toBe("at (8, 12) mm, back");
    expect(describeChange("remove_component", { x: 8, y: 12 }, {})).toBe("was at (8, 12) mm");
  });

  it("describes routing", () => {
    const track = { start: { x: 1, y: 2 }, end: { x: 5.5, y: 2 }, width: 0.25, layer: "F.Cu", net: "GND", locked: false };
    expect(describeChange("add_track", {}, track)).toBe("(1, 2) to (5.5, 2), 0.25 mm wide on F.Cu, GND");
    expect(describeChange("remove_track", { ...track, net: "" }, {})).toBe("was (1, 2) to (5.5, 2) mm on F.Cu");
    expect(describeChange("edit_track", { end: { x: 1, y: 2 }, layer: "F.Cu", net: "GND" }, { end: { x: 3, y: 2 }, layer: "B.Cu", net: "" })).toBe(
      "end (1, 2) → (3, 2) · layer F.Cu → B.Cu · net GND → none",
    );
    expect(describeChange("add_via", {}, { x: 5.5, y: 2, diameter: 0.6, drill: 0.3, net: "GND" })).toBe("at (5.5, 2), ⌀0.6/0.3 mm, GND");
    expect(describeChange("remove_via", { x: 5.5, y: 2, diameter: 0.6, drill: 0.3, net: "GND" }, {})).toBe("was at (5.5, 2) mm, GND");
    expect(describeChange("edit_via", { x: 5.5, diameter: 0.6 }, { x: 6, diameter: 0.8 })).toBe("x 5.5 → 6 · diameter 0.6 → 0.8");
  });

  it("describes zones, drawings, texts and layers", () => {
    const box = [[0, 0], [9, 0], [9, 9], [0, 9]];
    const zone = { outline: box, holes: [], layers: ["F.Cu", "B.Cu"], net: "GND", keepout: null };
    expect(describeChange("add_zone", {}, zone)).toBe("GND zone on F.Cu, B.Cu, 4 corners");
    expect(describeChange("remove_zone", { ...zone, net: "", keepout: { tracks: false } }, {})).toBe("was keep-out area on F.Cu, B.Cu, 4 corners");
    expect(describeChange("edit_zone", { outline: box, holes: [], layers: ["F.Cu"] }, { outline: box.slice(1), holes: [box], layers: ["B.Cu"] })).toBe(
      "outline 4 → 3 corners · cut-outs 0 → 1 · layers F.Cu → B.Cu",
    );
    expect(describeChange("edit_zone", { outline: box, clearance: 0.2 }, { outline: [...box].reverse(), clearance: 0.3 })).toBe("outline moved · clearance 0.2 → 0.3");
    expect(describeChange("edit_zone", { keepout: { tracks: true, vias: true } }, { keepout: { tracks: false, vias: true } })).toBe("tracks yes → no");
    expect(describeChange("add_graphic", {}, { shape: "rect", points: [[0, 0], [1, 1]], layer: "Edge.Cuts", width: 0.1 })).toBe("rect on Edge.Cuts");
    expect(describeChange("remove_text", { text: "Rev\nA", layer: "F.SilkS" }, {})).toBe("was “Rev / A” on F.SilkS");
    expect(describeChange("edit_layer", { user_name: "", type: "signal" }, { user_name: "Ground", type: "power" })).toBe("user name none → Ground · type signal → power");
    expect(describeChange("set_copper_layer_count", { count: 2 }, { count: 4 })).toBe("2 → 4");
    expect([1, 3].map((zones) => describeChange("fill_zones", { zones }, {}))).toEqual(["1 zone", "3 zones"]);
  });
});
