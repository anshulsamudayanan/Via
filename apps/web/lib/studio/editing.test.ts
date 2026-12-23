import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { Carry } from "./carry";
import { type Placement, placementOf } from "./component-state";
import { Connectivity, missingText, shortText } from "./connectivity";
import { type Edit, EditHistory, mergeEdits } from "./edits";
import { LiveBoard } from "./live-board";
import { anotherOf, duplicates, nextReference } from "./new-parts";
import { exists, KIND_NAMES } from "./scene";
import { TrackDrag } from "./track-drag";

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
    new Carry(live, { parts: ids.map((i) => ({ id: i, at: at(i), part: live.part(at(i)).source })) }, pivot, follow);
  const connectivity = new Connectivity(live);
  /** What the edits took apart or brought together. */
  const issues = () => {
    const { missing, shorts } = connectivity;
    const { scene } = live;
    return [...missing.filter((m) => m.apart).map((m) => `${scene.nets[m.net]!.name}: ${missingText(scene, m, connectivity.groups(m.net))}`), ...shorts.filter((s) => s.made).map((s) => shortText(scene, s)).sort()];
  };
  return { live, history, commit, at, carry, connectivity, issues };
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

  describe("what is attached halfway along a track", () => {
    /** A via on c2 at (120, 105), which is in the middle of nowhere otherwise. */
    const withVia = () => open((d) => d.vias.push({ ...d.vias[0]!, id: id("d2"), net: "VCC", position: { x: 120, y: 105 } }));
    const added = (edits: Edit[]) => edits.flatMap((e) => (e.kind === "add_track" ? [[e.after.start.x, e.after.start.y, e.after.end.x, e.after.end.y, e.after.width, e.after.layer, e.after.net]] : []));
    const changed = (edits: Edit[]) => by(edits.filter((e) => e.kind !== "add_track"));

    it("stays attached to a via: the track gets a corner there", () => {
      const b = withVia();
      // The corner of c1 and c2 is moved up by 2.
      const c = new Carry(b.live, { copper: new Map([[b.at(id("c1")), "end"], [b.at(id("c2")), "start"]]) }, { x: 109.175, y: 105 }, true);
      c.moveBy(0, -2);
      expect(changed(c.edits())).toEqual({ c1: { end: { x: 109.175, y: 103 } }, c2: { start: { x: 109.175, y: 103 }, end: { x: 120, y: 105 } } });
      expect(added(c.edits())).toEqual([[120, 105, 140, 105, 0.25, "F.Cu", "VCC"]]);
      b.commit(c.edits());
      expect(b.issues()).toEqual([]);
    });

    it("follows a via that the track runs through", () => {
      const b = withVia();
      const c = new Carry(b.live, { copper: new Map([[b.at(id("d2")), "whole"]]) }, { x: 120, y: 105 }, true);
      c.moveBy(1, 2);
      expect(changed(c.edits())).toEqual({ d2: { x: 121, y: 107 }, c2: { end: { x: 121, y: 107 } } });
      expect(added(c.edits())).toEqual([[121, 107, 140, 105, 0.25, "F.Cu", "VCC"]]);
      c.moveBy(3, 0); // along the track, which stays as it is then
      expect(c.edits()).toHaveLength(1);
    });

    it("follows a part's pad that the track runs through", () => {
      // c1 goes on through R1.1, 3 mm farther down.
      const b = open((d) => (d.tracks[0]!.start = { x: 109.175, y: 113 }));
      const edits = moved(b, [R1], 1, 0);
      expect(changed(edits)).toEqual({ "01": { x: 111, y: 110 }, c1: { end: { x: 110.175, y: 110 } }, c4: { start: { x: 111.825, y: 110 } } });
      expect(added(edits)).toEqual([[110.175, 110, 109.175, 105, 0.25, "F.Cu", "VCC"]]);
    });

    it("stays attached to a track that branches off, or takes it along with a part that has both ends", () => {
      const branch = (d: PCBDesign, x: number) => d.tracks.push({ ...d.tracks[1]!, id: id("c9"), start: { x, y: 107 }, end: { x: 109.175, y: 107 } });
      const b = open((d) => branch(d, 105));
      const edits = moved(b, [R1], 1, 0);
      expect([changed(edits).c1, changed(edits).c9, added(edits)]).toEqual([{ start: { x: 110.175, y: 110 }, end: { x: 109.175, y: 107 } }, undefined, [[109.175, 107, 109.175, 105, 0.25, "F.Cu", "VCC"]]]);

      // From J1.1 to J1.2, both on VCC here, and from the middle of that to the right.
      const bridge = open((d) => {
        d.components[2]!.pads[1]!.net = "VCC";
        const { 1: c2 } = d.tracks;
        d.tracks.push({ ...c2!, id: id("c9"), start: { x: 140, y: 115 }, end: { x: 140, y: 117.54 } }, { ...c2!, id: id("ca"), start: { x: 140, y: 116 }, end: { x: 145, y: 116 } });
      });
      const parts = changed(moved(bridge, [J1], 0, 2));
      expect([parts.c9, parts.ca]).toEqual([{ start: { x: 140, y: 117 }, end: { x: 140, y: 119.54 } }, { start: { x: 140, y: 118 } }]);
    });

    it("comes apart when nothing is meant to follow", () => {
      const b = withVia();
      const c = new Carry(b.live, { copper: new Map([[b.at(id("d2")), "whole"]]) }, { x: 120, y: 105 }, false);
      c.moveBy(1, 2);
      expect(by(c.edits())).toEqual({ d2: { x: 121, y: 107 } });
    });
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
    expect(flipped(J1)).toEqual({ "03": { rotation: 180, side: "bottom" } });
  });
});

describe("sliding a track", () => {
  /** What moving it does to the tracks that are there, and the new pieces that lead back to what stays. */
  const slide = (b: Opened, track: string, x: number, y: number) => {
    const drag = new TrackDrag(b.live, b.at(id(track)));
    drag.moveBy(x, y);
    const edits = drag.edits();
    const added = edits.filter((e) => e.kind === "add_track").map((e) => e.after);
    return { edits: by(edits.filter((e) => e.kind !== "add_track")), added: added.map((t) => [t.start!.x, t.start!.y, t.end!.x, t.end!.y]), first: added[0] };
  };

  it("makes its neighbours longer or shorter, so that they stay straight", () => {
    const b = open();
    // c2 along y = 105, between c1 down to R1.1 and c3 down to J1.1. Along itself it can't be moved.
    expect(slide(b, "c2", 3, -1)).toEqual({ edits: { c1: { end: { x: 109.175, y: 104 } }, c2: { start: { x: 109.175, y: 104 }, end: { x: 140, y: 104 } }, c3: { start: { x: 140, y: 104 } } }, added: [] });
    expect(slide(b, "c2", 3, 0)).toEqual({ edits: {}, added: [] });
    // Down to R1.1 at y = 110 and no farther. Nothing is left of c1 then.
    const { edits } = slide(b, "c2", 0, 20);
    expect(edits).toEqual({ c1: {}, c2: { start: { x: 109.175, y: 110 }, end: { x: 140, y: 110 } }, c3: { start: { x: 140, y: 110 } } });
  });

  it("leads back to a pad or via at 45 degrees", () => {
    const b = open(); // c4 along y = 110, from R1.2 at x = 110.825 to the via at 118
    const { edits, added, first } = slide(b, "c4", 0, 1);
    expect(edits).toEqual({ c4: { start: { x: 111.825, y: 111 }, end: { x: 117, y: 111 } } });
    expect(added).toEqual([[110.825, 110, 111.825, 111], [118, 110, 117, 111]]);
    expect(first).toMatchObject({ width: 0.3, layer: "F.Cu", net: "SIG" });
    // The slants take no more than a quarter of its 7.175 mm each: 1.79375. Before them it goes straight.
    expect(slide(b, "c4", 0, 3)).toMatchObject({
      edits: { c4: { start: { x: 112.61875, y: 113 }, end: { x: 116.20625, y: 113 } } },
      added: [[110.825, 110, 110.825, 111.20625], [110.825, 111.20625, 112.61875, 113], [118, 110, 118, 111.20625], [118, 111.20625, 116.20625, 113]],
    });
  });

  it("lets an end that nothing is attached to go along", () => {
    // c8 from J1.2 (140, 117.54) to (125, 117.54)
    expect(slide(open(), "c8", 0, 1)).toMatchObject({ edits: { c8: { start: { x: 139, y: 118.54 }, end: { x: 125, y: 118.54 } } }, added: [[140, 117.54, 139, 118.54]] });
  });

  it("takes tracks along that branch off, each in its own direction", () => {
    const branch = (end: { x: number; y: number }, locked = false) => open((d) => d.tracks.push({ ...d.tracks[1]!, id: id("c9"), start: { x: 120, y: 105 }, end, locked }));
    expect(slide(branch({ x: 120, y: 108 }), "c2", 0, -1).edits.c9).toEqual({ start: { x: 120, y: 104 } });
    expect(slide(branch({ x: 123, y: 108 }), "c2", 0, -1).edits.c9).toEqual({ start: { x: 119, y: 104 } }); // at 45 degrees
  });

  it("leads back to what it runs through, and to a branch that is locked", () => {
    const via = open((d) => d.vias.push({ ...d.vias[0]!, id: id("d2"), net: "VCC", position: { x: 120, y: 105 } })); // 0.6 wide
    expect(slide(via, "c2", 0, -1).added).toEqual([[120, 105, 120, 104]]);
    expect(slide(via, "c2", 0, -0.2).added).toEqual([]); // it still runs through it
    // c1 is what the via is on now, so c2 can come no farther than there: at y = 107 instead of 110.
    const below = open((d) => d.vias.push({ ...d.vias[0]!, id: id("d2"), net: "VCC", position: { x: 109.175, y: 107 } }));
    expect(slide(below, "c2", 0, 20).edits).toMatchObject({ c1: { end: { x: 109.175, y: 107 } }, c2: { start: { x: 109.175, y: 107 }, end: { x: 140, y: 107 } } });

    const locked = open((d) => d.tracks.push({ ...d.tracks[1]!, id: id("c9"), start: { x: 120, y: 105 }, end: { x: 120, y: 108 }, locked: true }));
    expect(slide(locked, "c2", 0, -1)).toMatchObject({ edits: { c2: { start: { y: 104 } } }, added: [[120, 105, 120, 104]] });
    expect(slide(locked, "c2", 0, 1).added).toEqual([]); // along the branch, so it is still on it
  });

  it("leaves a locked neighbour, an arc and a junction where they are", () => {
    const locked = open((d) => (d.tracks[0]!.locked = true));
    expect(slide(locked, "c2", 0, -1)).toEqual({ edits: { c2: { start: { x: 110.175, y: 104 }, end: { x: 140, y: 104 } }, c3: { start: { x: 140, y: 104 } } }, added: [[109.175, 105, 110.175, 104]], first: expect.anything() });
    // c7 from the arc's end (120, 114) into C1.1
    expect(slide(open(), "c7", 0.2, 0)).toMatchObject({ edits: { c7: { start: { x: 120.2, y: 114.2 }, end: { x: 120.2, y: 115.575 } } }, added: [[120, 114, 120.2, 114.2], [120, 115.775, 120.2, 115.575]] });
    const junction = open((d) => d.tracks.push({ ...d.tracks[1]!, id: id("c9"), start: { x: 140, y: 105 }, end: { x: 143, y: 105 } }));
    expect(slide(junction, "c2", 0, -1).added).toEqual([[140, 105, 139, 104]]);
  });

  it("ends where its neighbours meet", () => {
    const b = open((d) => {
      d.tracks[0] = { ...d.tracks[0]!, start: { x: 120, y: 120 }, end: { x: 122, y: 118 } };
      d.tracks[1] = { ...d.tracks[1]!, start: { x: 122, y: 118 }, end: { x: 124, y: 118 } };
      d.tracks[2] = { ...d.tracks[2]!, start: { x: 124, y: 118 }, end: { x: 126, y: 120 } };
    });
    // Both slants lead to (123, 117).
    expect(slide(b, "c2", 0, -5)).toMatchObject({ edits: { c1: { end: { x: 123, y: 117 } }, c2: {}, c3: { start: { x: 123, y: 117 } } }, added: [] });
  });

  it("keeps the place where it was taken hold of on the grid", () => {
    const b = open();
    const drag = new TrackDrag(b.live, b.at(id("c2")), { x: 120.1, y: 105.05 });
    drag.moveBy(0, -0.9, (x, y) => [Math.round(x * 2) / 2, Math.round(y * 2) / 2]);
    expect(drag.lead).toEqual({ x: 120.1, y: 104 });
  });

  it("changes no connection", () => {
    for (const track of ["c1", "c2", "c3", "c4", "c5", "c7", "c8"]) {
      for (const [x, y] of [[0.3, 0.3], [-0.3, 0.2], [2, -2]] as const) {
        const b = open((d) => d.tracks.push({ ...d.tracks[1]!, id: id("c9"), start: { x: 120, y: 105 }, end: { x: 123, y: 108 } }));
        const drag = new TrackDrag(b.live, b.at(id(track)));
        drag.moveBy(x, y);
        b.commit(drag.edits());
        expect(b.connectivity.missing).toEqual([]);
      }
    }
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
    expect(b.issues()).toEqual(["VCC: R1.1 to a track on F.Cu from J1.1", "SIG: R1.2 to a track on F.Cu from C1.1"]);
    expect(b.connectivity.missing.filter((m) => m.apart).map((m) => m.length)).toEqual([3, 3]);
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
    expect(b.issues()).toEqual(["A track on F.Cu (VCC) touches a track on F.Cu (SIG)", "R1.2 (SIG) touches a track on F.Cu (VCC)"]);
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
    expect(b.issues()).toEqual(["SIG: a track on F.Cu to a track on F.Cu from C1.1"]);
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
    const c = new Carry(b.live, { parts: [first!] }, placementOf(first!.part), true);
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

  it("adds up edits of tracks and vias, also of new ones", () => {
    const track = (kind: "add_track" | "edit_track" | "remove_track", i: string, after = {}) => ({ kind, target: { kind: "track", id: i }, after }) as Edit;
    const net = mergeEdits([track("add_track", "new", { width: 1, net: "A" }), track("add_track", "gone", { width: 1 }), track("edit_track", "old", { width: 2 }), track("edit_track", "new", { width: 3 }), track("remove_track", "gone"), track("remove_track", "old")]);
    expect(net.map((e) => [e.kind, e.target.id, e.after])).toEqual([["add_track", "new", { width: 3, net: "A" }], ["remove_track", "old", {}]]);
  });
});
