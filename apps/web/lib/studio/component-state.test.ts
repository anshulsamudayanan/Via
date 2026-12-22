import type { Footprint, Pad, PCBDesign, PcbLayerDef } from "@via/types";
import { describe, expect, it } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";

import { angle, applyState, layerFlip, newComponent, takesNet } from "./component-state";

/*
 * By hand from via_reference_v8.kicad_pcb: R1 at (110, 110), pads at x -0.825 (VCC) and +0.825 (SIG) of it, front.
 * edit-parity.test.ts compares every part of the other boards with the engine.
 */
const design = fixture as unknown as PCBDesign;
const flip = layerFlip(design.layers);
const r1 = design.components[0]!;
const pads = (c: Footprint) => c.pads.map((p) => [p.position.x, p.position.y, p.rotation, p.layers[0], p.net]);

describe("a component after an edit", () => {
  it("carries its pads when it is moved, turned and flipped", () => {
    expect(pads(applyState(r1, { x: 112.5 }, flip))).toEqual([[111.675, 110, 0, "F.Cu", "VCC"], [113.325, 110, 0, "F.Cu", "SIG"]]);
    // Counter-clockwise on screen: the left pad goes down.
    expect(pads(applyState(r1, { rotation: 90 }, flip))).toEqual([[110, 110.825, 90, "F.Cu", "VCC"], [110, 109.175, 90, "F.Cu", "SIG"]]);
    // KiCad's flip: mirrored about the vertical axis through the part, which reads as 180 degrees on the back.
    const flipped = applyState(r1, { side: "bottom", rotation: 180 }, flip);
    expect(pads(flipped)).toEqual([[110.825, 110, 180, "B.Cu", "VCC"], [109.175, 110, 180, "B.Cu", "SIG"]]);
    expect([flipped.side, flipped.layer, flipped.graphics[0]!.layer]).toEqual(["bottom", "B.Cu", r1.graphics[0]!.layer.replace("F.", "B.")]);
    expect(pads(applyState(flipped, { side: "top", rotation: 0 }, flip))).toEqual(pads(r1));
  });

  it("changes only what it is told to", () => {
    const c = applyState(r1, { value: "4k7", locked: true, flags: { dnp: true }, properties: { MPN: "RC0603", Gone: null }, pad_nets: { "1": null } }, flip);
    expect(c).toEqual({ ...r1, value: "4k7", locked: true, attributes: ["smd", "dnp"], properties: { ...r1.properties, MPN: "RC0603" }, pads: [r1.pads[0], { ...r1.pads[1], net: null }] });
    expect(applyState(c, { flags: { dnp: false }, properties: { MPN: null } }, flip)).toMatchObject({ attributes: ["smd"], properties: r1.properties });
    expect(r1.attributes).toEqual(["smd"]); // the original is left alone
  });

  it("copies a footprint as a part of its own", () => {
    const base = { ...r1, properties: { ...r1.properties, Sheetname: "Power", Sheetfile: "power.kicad_sch" } };
    const c = newComponent(base, "n1", { copy_of: r1.id!, x: 0, y: 0, rotation: 0, side: "top", reference: "R2", pad_nets: { "0": null } }, flip);
    expect([c.id, c.reference, c.pads.map((p) => [p.id, p.uuid, p.position.x, p.net])]).toEqual(["n1", "R2", [["n1/pad:0", null, -0.825, null], ["n1/pad:1", null, 0.825, "SIG"]]]);
    expect(c.properties).toEqual(r1.properties);
  });
});

describe("KiCad's rules", () => {
  it("counts angles from 0 up to 360", () => {
    expect([-90, 360, 725.5, -1e-9, 359.9999999].map(angle)).toEqual([270, 0, 5.5, 0, 0]);
  });

  it("pairs copper layers from the outside in, whatever they are called", () => {
    const layer = (name: string, index: number, side: PcbLayerDef["side"], kind: PcbLayerDef["kind"] = "copper"): PcbLayerDef => ({ name, index, side, kind, source_type: null, user_name: null });
    const f = layerFlip([layer("Top", 0, "top"), layer("Ground", 1, "inner"), layer("Power", 2, "inner"), layer("Bottom", 31, "bottom"), layer("F.SilkS", 37, "top", "silkscreen")]);
    expect(["Top", "Ground", "Bottom", "F.SilkS", "B.Fab", "Edge.Cuts", "Dwgs.User"].map(f)).toEqual(["Bottom", "Power", "Top", "B.SilkS", "F.Fab", "Edge.Cuts", "Dwgs.User"]);
  });

  it("knows which pads can have a net", () => {
    const hole = (more: Partial<Pad>): Pad => ({ ...r1.pads[0]!, type: "npth", shape: "circle", size: { x: 3, y: 3 }, layers: ["F.Cu", "B.Cu"], drill: { diameter: 3, slot_length: null, offset: null }, ...more });
    const ok = (more: Partial<Pad>) => takesNet(hole(more), (l) => l.endsWith(".Cu"));
    expect(ok({ type: "smd", drill: null })).toBe(true);
    expect(ok({ type: "smd", drill: null, layers: ["F.Paste"] })).toBe(false);
    expect(ok({})).toBe(false); // a mounting hole: no copper around it
    expect(ok({ size: { x: 5, y: 5 } })).toBe(true);
    expect(ok({ shape: "rect" })).toBe(true); // the corners are copper
    expect(ok({ drill: { diameter: 3, slot_length: null, offset: { x: 0.5, y: 0 } } })).toBe(true);
    const slot = { shape: "oval", drill: { diameter: 3, slot_length: 5, offset: null } };
    expect([ok({ ...slot, size: { x: 3, y: 5 } }), ok({ ...slot, size: { x: 3, y: 5.5 } })]).toEqual([false, true]);
  });
});
