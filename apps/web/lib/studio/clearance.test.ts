import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { Clearance, classRule, type Conflict, conflictText, sizeWarning } from "./clearance";
import { LiveBoard } from "./live-board";
import { disc, segment } from "./shapes";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb (positions in
 * editing.test.ts). It states no rules, so KiCad's defaults count: 0.2 between copper, 0.25 to and between holes, 0.5 to the edge.
 */
const design = fixture as unknown as PCBDesign;

function open(change: (d: PCBDesign) => void = () => undefined) {
  const d = structuredClone(design);
  change(d);
  const live = new LiveBoard(openBoard(d));
  const rules = new Clearance(live);
  const net = (name: string | null) => live.scene.nets.findIndex((n) => n.name === name);
  const said = (c: Conflict | null) => c && conflictText(live.scene, c, "mm");
  return {
    live,
    between: (a: string | null, b: string | null) => rules.between(net(a), net(b)),
    /** A new track of 0.25 mm. */
    track: (of: string | null, layer: string, x1: number, y1: number, x2: number, y2: number) => said(rules.check({ shape: segment(x1, y1, x2, y2, 0.125), on: live.copper.layers([layer]), net: net(of) })),
    /** A new via of 0.6 mm with a hole of 0.3 mm. */
    via: (of: string | null, x: number, y: number) => said(rules.check({ shape: disc(x, y, 0.3), on: -1, net: net(of), hole: disc(x, y, 0.15) })),
  };
}
const netClass = (name: string, clearance: number | null, nets: string[], width: number | null = null) => ({ name, clearance, track_width: width, via_diameter: null, via_drill: null, nets });

describe("copper to copper", () => {
  it("keeps 0.2 mm, on the same layer and to other nets only", () => {
    const { track } = open();
    // R1.2 ends at y = 110.475, a track along y = 110.7 begins at 110.575.
    expect(track("GND", "F.Cu", 110.5, 110.7, 113, 110.7)).toBe("Too close to R1.2 (SIG): 0.100 mm, 0.200 mm needed");
    expect(track("GND", "F.Cu", 110.5, 110.8, 113, 110.8)).toBeNull();
    expect(track("GND", "F.Cu", 110.5, 110.7996, 113, 110.7996)).toBeNull(); // KiCad lets half a micrometre pass
    expect(track("GND", "F.Cu", 110.5, 110.799, 113, 110.799)).toBe("Too close to R1.2 (SIG): 0.199 mm, 0.200 mm needed");
    expect(track("GND", "F.Cu", 110.5, 110.5, 113, 110.5)).toBe("Touches R1.2 (SIG)");
    expect(track("GND", "B.Cu", 110.5, 110.7, 113, 110.7)).toBeNull();
    expect(track("SIG", "F.Cu", 110.5, 110.7, 113, 110.7)).toBeNull();
    expect(track(null, "F.Cu", 110.5, 110.7, 113, 110.7)).toMatch(/^Too close to R1.2/);
  });

  it("names what it lacks the most space to", () => {
    const { track, via } = open();
    // From R1.1 (VCC) past R1.2 to the SIG track along y = 110, which begins at 109.85: 0.15 to the pad's top at 109.525, 0.025 to the track.
    expect(track("GND", "F.Cu", 110.5, 109.7, 113, 109.7)).toBe("Touches R1.2 (SIG)");
    expect(track("GND", "F.Cu", 111.6, 109.7, 113, 109.7)).toBe("Too close to a track on F.Cu (SIG): 0.025 mm, 0.200 mm needed");
    expect(via("VCC", 118, 109.3)).toBe("Too close to a via (SIG): 0.100 mm, 0.200 mm needed"); // 0.7 less two radii of 0.3
    // 0.7 to its right it is closer to the track that leaves that via at 45 degrees on the back: 0.7 / sqrt 2 - 0.15 - 0.3.
    expect(via("VCC", 118.7, 110)).toBe("Too close to a track on B.Cu (SIG): 0.044 mm, 0.200 mm needed");
  });

  it("goes by the larger clearance of both nets' classes, and never below the board's minimum", () => {
    const { between, track } = open((d) => {
      d.constraints.net_classes = [netClass("Default", 0.2, ["VCC"]), netClass("fast", 0.1, ["GND"]), netClass("hv", 0.6, ["SIG"]), netClass("wide", null, ["SIG"])];
      d.constraints.rules = { min_clearance: 0.15 };
    });
    expect([between("VCC", "GND"), between("SIG", "GND"), between("GND", "GND"), between(null, "GND")]).toEqual([0.2, 0.6, 0.15, 0.2]);
    expect(track("GND", "F.Cu", 110.5, 110.7, 113, 110.7)).toBe("Too close to R1.2 (SIG): 0.100 mm, 0.600 mm needed");
  });

  it("takes a pad's own clearance instead, when it has one", () => {
    const own = (clearance: number, min = 0) => open((d) => {
      d.components[0]!.pads[1]!.clearance = clearance;
      d.constraints.rules = { min_clearance: min };
    }).track("GND", "F.Cu", 110.5, 110.7, 113, 110.7);
    expect([own(0.05), own(0), own(0.05, 0.15), own(1)]).toEqual([
      null, "Too close to R1.2 (SIG): 0.100 mm, 0.200 mm needed", "Too close to R1.2 (SIG): 0.100 mm, 0.150 mm needed", "Too close to R1.2 (SIG): 0.100 mm, 1.000 mm needed",
    ]);
  });
});

describe("holes", () => {
  it("keeps copper 0.25 mm from a hole without copper", () => {
    const { track } = open(); // H1: 3.2 mm at (145, 105)
    expect(track("SIG", "F.Cu", 143.1, 104, 143.1, 106)).toBe("Too close to the hole of H1 (no net): 0.175 mm, 0.250 mm needed"); // 1.9 - 1.6 - 0.125
    expect(track("SIG", "B.Cu", 143.02, 104, 143.02, 106)).toBeNull();
  });

  it("keeps holes 0.25 mm apart, also those of one net", () => {
    const { via } = open(); // the SIG via's hole: 0.3 mm at (118, 110)
    expect(via("SIG", 118.5, 110)).toBe("Too close to the hole of a via (SIG): 0.200 mm, 0.250 mm needed between holes");
    expect(via("SIG", 118.55, 110)).toBeNull();
    expect(via("SIG", 118, 110)).toBe("There is a hole here already: a via (SIG)");
    expect(open((d) => (d.constraints.rules = { min_hole_to_hole: 0.1 })).via("SIG", 118.5, 110)).toBeNull();
  });
});

describe("what isn't copper", () => {
  it("keeps 0.5 mm from the middle of the board's edge", () => {
    const { track } = open(); // the top edge is y = 100
    expect(track("VCC", "F.Cu", 120, 100.5, 125, 100.5)).toBe("Too close to the board's edge: 0.375 mm, 0.500 mm needed");
    expect(track("VCC", "F.Cu", 120, 100.625, 125, 100.625)).toBeNull();
    expect(track("VCC", "F.Cu", 120, 99, 120, 101)).toBe("Crosses the board's edge");
    expect(open((d) => (d.constraints.rules = { min_copper_edge_clearance: 0.3 })).track("VCC", "F.Cu", 120, 100.5, 125, 100.5)).toBeNull();
  });

  it("knows an edge that a footprint draws, and slots without copper", () => {
    const { track } = open((d) => {
      const [r1, , j1] = d.components as [PCBDesign["components"][0], unknown, PCBDesign["components"][0]];
      j1.graphics.push({ ...r1.graphics[0]!, kind: "line", layer: "Edge.Cuts", points: [{ x: 130, y: 110 }, { x: 130, y: 112 }] });
      Object.assign(d.components[3]!.pads[0]!.drill!, { diameter: 3.2, slot_length: 5 });
    });
    expect(track("SIG", "F.Cu", 130.6, 110, 130.6, 112)).toBe("Too close to the board's edge: 0.475 mm, 0.500 mm needed");
    expect(track("SIG", "F.Cu", 143.02, 104, 143.02, 106)).toBe("Too close to the board's edge: 0.255 mm, 0.500 mm needed"); // 1.98 - 1.6 - 0.125
  });

  it("stays out of keep-out areas, as far as they are about tracks or vias", () => {
    const area = { ...design.zones[0]!, id: "k", layers: ["F.Cu"], net: null, name: "Antenna", keepout: true, filled: false, fills: [], outline: [[130, 108], [135, 108], [135, 112], [130, 112]].map(([x, y]) => ({ x: x!, y: y! })) };
    const rules = { tracks: false, vias: true, pads: true, copper_pour: false, footprints: true };
    const { track, via } = open((d) => d.zones.push({ ...area, keepout_rules: rules }));
    expect(track("VCC", "F.Cu", 132, 110, 133, 110)).toBe("Not allowed in the keep-out area Antenna"); // all of it inside
    expect(track("VCC", "F.Cu", 129.875, 108, 129.875, 112)).toBeNull(); // up to its border
    expect(track("VCC", "B.Cu", 132, 110, 133, 110)).toBeNull();
    expect(via("VCC", 132, 110)).toBeNull();
    expect(open((d) => d.zones.push({ ...area, keepout_rules: { ...rules, vias: false } })).via("VCC", 132, 110)).toBe("Not allowed in the keep-out area Antenna");
  });
});

describe("sizes", () => {
  it("takes the net's class, or else the default one", () => {
    const constraints = { ...design.constraints, net_classes: [netClass("Default", 0.2, [], 0.25), netClass("slow", 0.1, ["SIG"]), netClass("power", 0.3, ["VCC", "SIG"], 1), netClass("other", 0.4, ["SIG"], 2)] };
    expect(classRule(constraints, "VCC", "track_width")).toEqual({ value: 1, name: "power" });
    expect(classRule(constraints, "SIG", "track_width")).toEqual({ value: 1, name: "power" }); // the first that says one
    expect(classRule(constraints, "SIG", "clearance")).toEqual({ value: 0.4, name: "other" }); // the largest
    expect(classRule(constraints, "GND", "track_width")).toEqual({ value: 0.25, name: "Default" });
    expect(classRule(constraints, "GND", "via_drill")).toBeNull();
    expect(classRule(design.constraints, "GND", "clearance")).toBeNull();
  });

  it("says when a size is below what the board allows", () => {
    const constraints = { ...design.constraints, rules: { min_track_width: 0.2, min_via_diameter: 0.5, min_through_hole_diameter: 0.3, min_via_annular_width: 0.1 } };
    const says = (sizes: Parameters<typeof sizeWarning>[1]) => sizeWarning(constraints, sizes, "mm");
    expect([says({ width: 0.2 }), says({ diameter: 0.5, drill: 0.3 }), says({})]).toEqual([null, null, null]);
    expect(says({ width: 0.15 })).toBe("This track is narrower than this board's rules allow: at least 0.200 mm");
    expect(says({ diameter: 0.45, drill: 0.3 })).toBe("This via is smaller than this board's rules allow: at least 0.500 mm");
    expect(says({ diameter: 0.5, drill: 0.2 })).toBe("The via's drill is smaller than this board's rules allow: at least 0.300 mm");
    expect(says({ diameter: 0.5, drill: 0.35 })).toBe("The ring around the via's drill is narrower than this board's rules allow: at least 0.100 mm"); // 0.075
    expect(sizeWarning(design.constraints, { width: 0.01 }, "mm")).toBeNull();
  });
});
