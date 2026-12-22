import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { Carry } from "./carry";
import { type Placement, placementOf } from "./component-state";
import { connectionChanges } from "./connections";
import { type Edit, EditHistory, mergeEdits } from "./edits";
import { LiveBoard } from "./live-board";
import { anotherOf, duplicates, nextReference } from "./new-parts";
import { exists, KIND_NAMES } from "./scene";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb:
 *   R1 (110, 110), front: R1.1 VCC at (109.175, 110), R1.2 SIG at (110.825, 110), pads 0.8 x 0.95
 *   J1 (140, 115), through-hole: J1.1 VCC at (140, 115), J1.2 GND at (140, 117.54), pads 1.7
 *   C1 (120, 115), back: C1.1 SIG at (120, 115.775), C1.2 GND at (120, 114.225)
 *   VCC, front: c1 R1.1-(109.175, 105), c2 -(140, 105), c3 -J1.1
 *   SIG: c4 R1.2-(118, 110) front, a via there, c5 -(120, 112) back, the arc c6 -(120, 114), c7 -C1.1
 *   GND, back: c8 J1.2-(125, 117.54)
 */
const design = fixture as unknown as PCBDesign;
const id = (n: string) => `a1f0b6a4-0000-4000-8000-0000000000${n}`;
const [R1, C1, J1] = [id("01"), id("02"), id("03")];

function open(change: (d: PCBDesign) => void = () => undefined) {
  const d = structuredClone(design);
  change(d);
  const live = new LiveBoard(openBoard(d));
  const history = new EditHistory();
  const commit = (changes: Edit[]) => live.update(history.set([...history.transactions, { label: "", changes }], history.cursor + 1), history);
  const at = (i: string) => live.find(i)!;
  const carry = (ids: string[], pivot = placementOf(live.part(at(ids[0]!)).source), follow = true) =>
    new Carry(live, ids.map((i) => ({ id: i, at: at(i), part: live.part(at(i)).source })), pivot, follow);
  return { live, history, commit, at, carry, issues: () => connectionChanges(live, history).map((c) => c.text) };
}
type Opened = ReturnType<typeof open>;
const moved = (b: Opened, ids: string[], x: number, y: number, follow = true) => {
  const c = b.carry(ids, undefined, follow);
  c.moveBy(x, y);
  return c.edits();
};
/** What each edit sets, by the last two digits of the object's id. */
const by = (edits: Edit[]) => Object.fromEntries(edits.map((e) => [e.target.id.slice(-2), e.after]));

describe("moving parts", () => {
  it("takes the ends of attached tracks along, and only those", () => {
    const b = open();
    expect(by(moved(b, [R1], 2, -1))).toEqual({
      "01": { x: 112, y: 109 },
      c1: { start: { x: 111.175, y: 109 } },
      c4: { start: { x: 112.825, y: 109 } },
    });
    // Through-hole pads hold tracks on both sides.
    expect(by(moved(b, [J1], 0, 5))).toEqual({ "03": { x: 140, y: 120 }, c3: { end: { x: 140, y: 120 } }, c8: { start: { x: 140, y: 122.54 } } });
    expect(by(moved(b, [R1], 2, -1, false))).toEqual({ "01": { x: 112, y: 109 } });
    expect(moved(b, [R1], 0, 0)).toEqual([]);
  });

  it("moves a track between two moved parts as a whole", () => {
    const b = open((d) => d.tracks.push({ ...d.tracks[0]!, id: id("c9"), start: { x: 109.175, y: 110 }, end: { x: 140, y: 115 } }));
    expect(by(moved(b, [R1, J1], 1, 1)).c9).toEqual({ start: { x: 110.175, y: 111 }, end: { x: 141, y: 116 } });
  });

  it("leaves locked tracks, other nets and other layers where they are", () => {
    const b = open((d) => {
      d.tracks[0]!.locked = true;
      d.tracks[3]!.net = "VCC";
      d.tracks.push({ ...d.tracks[3]!, id: id("c9"), net: "SIG", layer: "B.Cu" });
    });
    expect(Object.keys(by(moved(b, [R1], 2, 0)))).toEqual(["01"]);
  });

  it("takes along a via in a pad, and the tracks that start at it", () => {
    const b = open((d) => {
      d.vias[0]!.position = { x: 110.825, y: 110.2 };
      d.tracks[4]!.start = { x: 110.825, y: 110.2 };
    });
    const edits = by(moved(b, [R1], 1, 0));
    expect(edits.d1).toEqual({ x: 111.825, y: 110.2 });
    expect(edits.c5).toEqual({ start: { x: 111.825, y: 110.2 } }); // on the back, where the pad isn't
  });

  it("turns and flips a group around one point, and each part with it", () => {
    const b = open();
    const c = b.carry([R1, J1], { x: 120, y: 110 } as Placement);
    const places = () => [R1, J1].map((i) => c.place(placementOf(b.live.part(b.at(i)).source)));
    c.rotate(90); // counter-clockwise on screen: what was left of the point is below it
    expect(places()).toEqual([{ x: 120, y: 120, rotation: 90, side: "top" }, { x: 125, y: 90, rotation: 90, side: "top" }]);
    c.flip();
    expect(places()).toEqual([{ x: 120, y: 120, rotation: 90, side: "bottom" }, { x: 115, y: 90, rotation: 90, side: "bottom" }]);
    c.rotate(90); // seen from the front, a turn undoes one made before the flip
    c.flip();
    expect(places()).toEqual([{ x: 110, y: 110, rotation: 0, side: "top" }, { x: 140, y: 115, rotation: 0, side: "top" }]);
  });

  it("keeps the first part on the grid", () => {
    const b = open((d) => (d.components[0]!.position = { x: 110.03, y: 110.04 }));
    const c = b.carry([R1]);
    c.moveBy(1.2, 0.1, (x, y) => [Math.round(x * 2) / 2, Math.round(y * 2) / 2]);
    expect(c.lead).toMatchObject({ x: 111, y: 110 });
  });

  it("leaves the tracks of a surface-mount part behind when it is flipped, but not those of a through-hole part", () => {
    const b = open();
    const flipped = (i: string) => {
      const c = b.carry([i]);
      c.flip();
      return by(c.edits());
    };
    expect(flipped(R1)).toEqual({ "01": { rotation: 180, side: "bottom" } });
    // J1.1 is the anchor and stays; J1.2, 2.54 below it, does too: the part is mirrored left to right.
    expect(flipped(J1)).toEqual({ "03": { rotation: 180, side: "bottom" }, c3: { end: { x: 140, y: 115 } }, c8: { start: { x: 140, y: 117.54 } } });
  });
});

describe("connections", () => {
  it("has nothing to report when the tracks follow", () => {
    const b = open();
    expect(b.issues()).toEqual([]);
    b.commit(moved(b, [R1], 2, -1));
    expect(b.issues()).toEqual([]);
  });

  it("names the pads that came apart, until the move is undone", () => {
    const b = open();
    b.commit(moved(b, [R1], 0, 3, false));
    expect(b.issues()).toEqual(["VCC: R1.1 no longer connected to J1.1", "SIG: R1.2 no longer connected to C1.1"]);
    b.live.update(b.history.set(b.history.transactions, 0), b.history);
    expect(b.issues()).toEqual([]);
  });

  it("finds copper of different nets that touches", () => {
    const b = open();
    const c = b.carry([R1]);
    c.rotate(90);
    b.commit(c.edits());
    // c1 now runs from R1.1 below to (109.175, 105), across R1.2 above: at y = 109.175 it is at x = 109.766.
    // c4 starts at R1.2's centre, 0.23 from the middle of c1: less than their half widths, 0.15 + 0.125.
    expect(b.issues()).toEqual(["R1.2 (SIG) touches a track on F.Cu (VCC)", "a track on F.Cu (VCC) touches a track on F.Cu (SIG)"]);
  });

  it("sees a pad given another net as touching its old track", () => {
    const b = open();
    b.commit([{ kind: "edit_component", target: { kind: "component", id: R1 }, after: { pad_nets: { "1": "GND" } } }]);
    expect(b.issues()).toEqual(["R1.2 (GND) touches a track on F.Cu (SIG)"]);
    expect(b.live.scene.nets.map((n) => [n.name, n.pads])).toEqual([["VCC", 2], ["SIG", 1], ["GND", 3]]);
  });

  it("finds tracks that only a removed part held together", () => {
    const b = open((d) => (d.tracks[3]!.start = { x: 110.825, y: 110.3 }, d.tracks.push({ ...d.tracks[3]!, id: id("c9"), start: { x: 110.825, y: 109.7 }, end: { x: 110.825, y: 107 } })));
    b.commit([{ kind: "remove_component", target: { kind: "component", id: R1 }, after: {} }]);
    expect(b.issues()).toEqual(["SIG: a track on F.Cu no longer connected to C1.1"]);
    expect(exists(b.live.scene, b.at(R1))).toBe(false);
  });

  it("doesn't blame an edit for what touched before", () => {
    const b = open((d) => (d.tracks[2]!.net = "SIG")); // c3 ends in J1.1, which is VCC
    b.commit(moved(b, [J1], 0.1, 0, false));
    expect(b.issues()).toEqual([]);
  });
});

describe("new parts", () => {
  it("numbers them after the highest in use", () => {
    expect(nextReference("R1", ["R1", "R7", "RN9", "C12"])).toBe("R8");
    expect(nextReference("LOGO", ["R1"])).toBe("LOGO1");
    expect(nextReference("", [])).toBe("X1");
  });

  it("copies a part as it is now, also when it is a copy itself", () => {
    const b = open();
    b.commit([{ kind: "edit_component", target: { kind: "component", id: R1 }, after: { x: 105, y: 120, value: "4k7", locked: true, pad_nets: { "0": null } } }]);
    const [first] = duplicates(b.live, b.history, [b.at(R1)]);
    expect(first!.create).toEqual({ copy_of: R1, reference: "R2", value: "4k7", pad_nets: { "0": null } });
    const c = new Carry(b.live, [first!], placementOf(first!.part), true);
    c.moveBy(3, 0);
    b.commit(c.edits());
    expect(b.history.of(first!.id)).toMatchObject({ kind: "add_component", after: { x: 108, y: 120, rotation: 0, side: "top" } });
    const [second] = duplicates(b.live, b.history, [b.at(first!.id)]);
    expect(second!.create).toEqual({ ...first!.create, reference: "R3" });
    expect([second!.part.position, second!.part.value]).toEqual([{ x: 108, y: 120 }, "4k7"]);
    // Pads of the copy are objects of their own, right behind it.
    const s = b.live.scene;
    const i = b.at(first!.id);
    expect([i, i + 1, i + 2].map((k) => `${KIND_NAMES[s.kind[k]!]}:${s.labels[k]}`)).toEqual(["component:R2", "pad:R2.1", "pad:R2.2"]);
  });

  it("starts one more of a footprint unconnected, on the front, with the footprint's name as its value", () => {
    const b = open((d) => Object.assign(d.components[1]!, { properties: { ...d.components[1]!.properties, MPN: "C0603" }, attributes: ["smd", "dnp"] }));
    const footprint = design.components[1]!.footprint;
    const p = anotherOf(b.live, footprint)!;
    expect(p.create).toEqual({ copy_of: C1, reference: "C2", value: footprint.split(":")[1], properties: { MPN: null }, flags: { dnp: false }, pad_nets: { "0": null, "1": null } });
    expect(p.part).toMatchObject({ side: "top", layer: "F.Cu", rotation: 0, position: { x: 120, y: 115 } });
    expect(anotherOf(b.live, "Nothing:here")).toBeNull();
  });
});

describe("history", () => {
  const set = (i: string, after: object): Edit => ({ kind: "edit_component", target: { kind: "component", id: i }, after });
  const t = (...changes: Edit[]) => ({ label: "", changes });

  it("tells which objects an undo, redo or another branch may change", () => {
    const h = new EditHistory();
    const [a, b, c] = [t(set("a", { x: 1, y: 1 })), t(set("b", { x: 1, y: 1 }), set("a", { x: 2, y: 2 })), t(set("c", { value: "1" }))];
    expect([...h.set([a, b], 2)].sort()).toEqual(["a", "b"]);
    expect(h.of("a")?.after).toEqual({ x: 2, y: 2 });
    expect([...h.set([a, b], 1)].sort()).toEqual(["a", "b"]);
    expect([h.of("a")?.after, h.of("b"), h.edited()]).toEqual([{ x: 1, y: 1 }, null, ["a"]]);
    expect([...h.set([a, c], 2)]).toEqual(["c"]); // the undone transaction is replaced
    expect([...h.set([a, c], 2)]).toEqual([]);
  });

  it("adds up edits of one object, field by field", () => {
    const net = mergeEdits([
      set("a", { x: 1, y: 1, properties: { MPN: "1", Maker: "x" }, pad_nets: { "0": "VCC" } }),
      set("b", { value: "1" }),
      set("a", { x: 2, y: 2, properties: { MPN: null }, pad_nets: { "1": null } }),
      { kind: "remove_component", target: { kind: "component", id: "b" }, after: {} },
    ]);
    expect(net.map((e) => [e.kind, e.after])).toEqual([
      ["edit_component", { x: 2, y: 2, properties: { MPN: null, Maker: "x" }, pad_nets: { "0": "VCC", "1": null } }],
      ["remove_component", {}],
    ]);
  });
});
