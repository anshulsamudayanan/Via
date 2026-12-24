import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { compareBoards, type Difference, said } from "./compare";
import { type Edit, EditHistory, STACKUP } from "./edits";
import { LiveBoard } from "./live-board";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb: a board of
 * 50 × 30 mm with R1 (10k) at (110, 110), C1 at (120, 115) on the back, three tracks of 0.25 mm on VCC (5, 30.825 and
 * 10 mm), three tracks and an arc of 0.3 mm with a via on SIG, one track of 0.5 mm on GND, and a GND zone on B.Cu.
 */
const design = fixture as unknown as PCBDesign;
const id = (n: string) => `a1f0b6a4-0000-4000-8000-0000000000${n}`;

const open = (change: (d: PCBDesign) => void = () => undefined) => {
  const d = structuredClone(design);
  change(d);
  return new LiveBoard(openBoard(d));
};
const edited = (...changes: Edit[]) => {
  const live = open();
  const history = new EditHistory();
  live.update(history.set([{ label: "Edits", changes }], 1), history);
  return live;
};
const edit = (kind: string, target: string, after: object = {}) => ({ kind, target: { kind: kind.slice(kind.indexOf("_") + 1), id: target }, after }) as Edit;

/** A row as people read it. */
const read = (d: Difference) => [`${d.kind} ${d.name}`, d.how, d.note("mm")];
const rows = (older: LiveBoard, newer: LiveBoard) => compareBoards(older, newer).map(read);
const facts = (d: Difference) => d.facts.map((f) => [f.what, ...said(f, "mm")]);

describe("comparing two boards", () => {
  it("finds nothing between a board and itself", () => {
    expect(rows(open(), open())).toEqual([]);
  });

  it("tells what is different about parts, by what it was and what it is", () => {
    const older = open();
    const newer = edited(
      edit("edit_component", id("01"), { x: 112, y: 109, rotation: 90, value: "22k", properties: { MPN: "RC0603" }, pad_nets: { 1: "GND" } }),
      edit("edit_component", id("03"), { side: "bottom" }),
      edit("remove_component", id("02")),
      edit("add_component", id("0f"), { copy_of: id("01"), x: 130, y: 120, rotation: 0, side: "top", reference: "R2" }),
    );
    const found = compareBoards(older, newer);
    expect(found.map(read)).toEqual([
      ["part C1", "removed", "100nF, Capacitor_SMD:C_0603_1608Metric, 120, 115 mm"],
      ["part J1", "changed", "Side: Front → Back"],
      ["part R1", "changed", "Value, Position, Rotation and 2 more"],
      ["part R2", "added", "10k, Resistor_SMD:R_0603_1608Metric, 130, 120 mm"],
    ]);
    expect(facts(found[2]!)).toEqual([["Value", "10k", "22k"], ["Position", "110, 110 mm", "112, 109 mm"], ["Rotation", "0°", "90°"], ["Net of pad 2", "SIG", "GND"], ["MPN", "None", "RC0603"]]);
    // 4 mm are 157.4803 mil.
    expect(said(found[2]!.facts[1]!, "mil")).toEqual(["4330.7087, 4330.7087 mil", "4409.4488, 4291.3386 mil"]);
    const at = (live: LiveBoard, n: string) => live.find(id(n))!;
    expect(found.map((d) => [d.was, d.now])).toEqual([[[at(older, "02")], []], [[at(older, "03")], [at(newer, "03")]], [[at(older, "01")], [at(newer, "01")]], [[], [at(newer, "0f")]]]);
    // The other way round, what was added is removed.
    expect(rows(newer, older).map(([what, how]) => `${what} ${how}`)).toEqual(["part C1 added", "part J1 changed", "part R1 changed", "part R2 removed"]);
  });

  it("puts tracks and vias together by net", () => {
    const newer = edited(
      edit("edit_track", id("c2"), { width: 0.5 }),
      edit("remove_track", id("c3")),
      edit("edit_via", id("d1"), { x: 118.5 }),
      edit("edit_track", id("c8"), { net: "SIG" }),
      edit("add_track", id("cf"), { start: { x: 130, y: 120 }, end: { x: 133, y: 124 }, width: 0.2, layer: "F.Cu", net: "SIG" }),
    );
    const found = compareBoards(open(), newer);
    expect(found.map(read)).toEqual([
      ["copper GND", "removed", "1 track removed"], // the net's only one: it is on SIG now
      ["copper SIG", "changed", "2 tracks added, 1 via changed"],
      ["copper VCC", "changed", "1 track removed, 1 track changed"],
    ]);
    expect(facts(found[2]!)).toEqual([["Tracks", "3", "2"], ["Length", "45.825 mm", "35.825 mm"], ["Widths", "0.25 mm", "0.25, 0.5 mm"]]);
    // 7.175 + 2.828 + 3.142 + 1.775 mm, then 15 and 5 more.
    expect(facts(found[1]!)).toEqual([["Tracks", "4", "6"], ["Length", "14.920 mm", "34.920 mm"], ["Widths", "0.3 mm", "0.2, 0.3, 0.5 mm"]]);
  });

  it("tells about zones, drawings, texts, layers and the board's size", () => {
    const down = (x1: number, y1: number, x2: number, y2: number) => ({ points: [[x1, y1], [x2, y2]] });
    const newer = edited(
      edit("edit_zone", id("e1"), { clearance: 0.6, pad_connection: "solid", outline: [[101, 101], [149, 101], [149, 131], [101, 131]] }),
      edit("remove_graphic", id("b2")),
      edit("edit_graphic", id("a2"), down(150, 100, 150, 132)),
      edit("edit_graphic", id("a3"), down(100, 132, 150, 132)),
      edit("edit_graphic", id("a4"), down(100, 132, 100, 100)),
      edit("edit_text", id("b1"), { text: "VIA REF B", bold: true }),
      { kind: "edit_layer", target: { kind: "layer", id: "F.Cu" }, after: { user_name: "Top" } } as Edit,
      { kind: "set_copper_layer_count", target: { kind: "stackup", id: STACKUP }, after: { count: 4 } } as Edit,
    );
    const found = compareBoards(open(), newer);
    expect(found.map(read)).toEqual([
      ["board Board", "changed", "Size, Area and Copper layers"],
      ["layer F.Cu", "changed", "Name: None → Top"],
      ["layer In1.Cu", "added", "Signal, None"],
      ["layer In2.Cu", "added", "Signal, None"],
      ["zone GND", "changed", "Outline, Clearance and Pads"],
      ["drawings Edge.Cuts", "changed", "3 lines changed"],
      ["drawings F.SilkS", "removed", "1 circle removed"],
      ["text VIA REF B", "changed", "Text and Style"],
    ]);
    expect(facts(found[0]!)).toEqual([["Size", "50 × 30 mm", "50 × 32 mm"], ["Area", "1500.0 mm²", "1600.0 mm²"], ["Copper layers", "2", "4"]]);
    expect(facts(found[4]!)).toEqual([
      ["Outline", "4 corners, 1344.0 mm², from 101, 101 to 149, 129 mm", "4 corners, 1440.0 mm², from 101, 101 to 149, 131 mm"], ["Clearance", "0.5 mm", "0.6 mm"], ["Pads", "Thermal spokes", "Solid"],
    ]);
  });

  it("knows objects again that have another id", () => {
    const renamed = (d: PCBDesign) => {
      for (const o of [...d.components, ...d.components.flatMap((c) => c.pads), ...d.tracks, ...d.vias, ...d.zones, ...d.graphics, ...d.outline.graphics, ...(d.texts ?? [])]) o.id = `other ${o.id}`;
    };
    expect(rows(open(), open(renamed))).toEqual([]);
    // A part by its reference; a track that is somewhere else is another track.
    const moved = open((d) => {
      renamed(d);
      const [{ position, pads, graphics }] = d.components as [PCBDesign["components"][number]];
      for (const p of [position, ...pads.map((q) => q.position), ...graphics.flatMap((g) => g.points)]) p.x += 1;
      d.tracks[0]!.end.y -= 1;
      // The ends of a track are the same whichever comes first.
      [d.tracks[2]!.start, d.tracks[2]!.end] = [d.tracks[2]!.end, d.tracks[2]!.start];
    });
    expect(rows(open(), moved)).toEqual([["part R1", "changed", "Position: 110, 110 mm → 111, 110 mm"], ["copper VCC", "changed", "1 track added, 1 track removed"]]);
    // Not by a reference that several parts have.
    const twins = (d: PCBDesign) => void (d.components[2]!.reference = "R1");
    expect(rows(open(twins), open((d) => {
      renamed(d);
      twins(d);
      d.components[0]!.value = "22k";
    })).map(([what, how]) => `${what} ${how}`)).toEqual(["part R1 removed", "part R1 added"]);
  });

  it("sees another footprint behind the same name, wherever the part is", () => {
    const changed = (d: PCBDesign) => {
      const [r1, c1] = d.components;
      r1!.pads[1]!.size.x += 0.1;
      c1!.graphics.push(structuredClone(c1!.graphics[0]!));
    };
    const [r1, c1] = [["part C1", "changed", "Drawings: 1 → 2, 1 of them different"], ["part R1", "changed", "Pads: 2 → 2, 1 of them different"]];
    expect(rows(open(), open(changed))).toEqual([r1, c1]);
    // In another order, or turned and on the other side, it is the same footprint.
    expect(rows(open(), open((d) => void d.components[0]!.pads.reverse()))).toEqual([]);
    expect(compareBoards(open(), edited(edit("edit_component", id("02"), { rotation: 37.5, side: "top", x: 111.111111 }))).map(facts)).toEqual([[["Position", "120, 115 mm", "111.111111, 115 mm"], ["Rotation", "90°", "37.5°"], ["Side", "Back", "Front"]]]);
  });

  it("says so when it can't show what is different", () => {
    const stack = (material: string, loss_tangent: number | null) => (d: PCBDesign) => void (d.stackup = { copper_finish: null, dielectric_constraints: null, layers: [{ name: "F.Cu", type: "copper", thickness: 0.035, material: null, epsilon_r: null, loss_tangent: null }, { name: "dielectric 1", type: "core", thickness: 1.51, material, epsilon_r: 4.5, loss_tangent }] });
    const [board] = compareBoards(open(stack("FR4", null)), open(stack("FR4", 0.02)));
    expect(facts(board!)).toEqual([["Stackup", "F.Cu 0.035 mm, dielectric 1 FR4 1.51 mm", "F.Cu 0.035 mm, dielectric 1 FR4 1.51 mm, but different in detail"]]);
    expect(rows(open(), open(stack("FR4", null)))[0]![2]).toBe("Stackup: None → F.Cu 0.035 mm, dielectric 1 FR4 1.51 mm");
  });
});
