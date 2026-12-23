import type { PCBDesign } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { worldToScreen } from "@/lib/pcb/viewport";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import type { Corner } from "./board-objects";
import { StudioController } from "./controller";
import type { Edit } from "./edits";
import { DEFAULT_PREFS } from "./preferences";
import { slide, stretched } from "./reshape";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb:
 *   the outline: four lines a1 (100, 100)-(150, 100), a2 -(150, 130), a3 (100, 130)-(150, 130), a4 (100, 130)-(100, 100)
 *   the zone e1 on B.Cu, GND: (101, 101), (149, 101), (149, 129), (101, 129)
 *   on F.SilkS: the text b1 at (125, 127), the circle b2 around (105, 125) through (106, 125)
 */
const design = fixture as unknown as PCBDesign;
const id = (n: string) => `a1f0b6a4-0000-4000-8000-0000000000${n}`;

let c: StudioController;
const says = vi.fn<(message: string) => void>();
const at = (n: string) => c.live.find(id(n))!;
const select = (...n: string[]) => c.select(n.map(at));
const steps = () => c.editor.history.transactions.slice(0, c.editor.history.cursor).map((t) => t.label);
/** What the last step set, by the last two digits of the object's id. New ones by their kind. */
const last = () => Object.fromEntries(c.editor.history.transactions[c.editor.history.cursor - 1]!.changes.map((e) => [e.kind.startsWith("add_") || e.kind.startsWith("remove_") ? e.kind : e.target.id.slice(-2), e.after]));
const line = (n: string) => c.live.graphic(at(n)).points;
/** Drags with the mouse from one board position to another. */
const drag = (a: Corner, b: Corner) => {
  const p = ([x, y]: Corner) => {
    const [sx, sy] = worldToScreen(c.viewport!, x, y);
    return { id: 1, x: sx, y: sy, button: 0, additive: false, touch: false };
  };
  c.pointerDown(p(a));
  c.pointerMove(p(b));
  c.pointerUp(p(b));
};

function open(change: (d: PCBDesign) => void = () => undefined): void {
  const d = structuredClone(design);
  change(d);
  c = new StudioController(openBoard(d), { ...DEFAULT_PREFS, grid: 0.5 });
  c.resize(1000, 600, 1);
  c.setEditable(true);
  c.editor.onNotice(says);
}
beforeEach(() => {
  says.mockReset();
  open();
});

describe("sliding an edge", () => {
  it("goes straight across, whatever the pointer does along it", () => {
    expect(slide([10, 0], [10, 5], [0, 0], [0, 5], { x: 2, y: 1 })).toEqual({ a: [12, 0], b: [12, 5], shift: { x: 2, y: 0 } });
  });

  it("keeps the directions of the edges next to it", () => {
    // A chamfer: the line x - y = 8 becomes x - y = 9, still between y = 0 and x = 10.
    const { a, b } = slide([8, 0], [10, 2], [0, 0], [10, 10], { x: 0.5, y: -0.5 });
    expect([a, b]).toEqual([[9, 0], [10, 1]]);
  });

  it("stops where one next to it would be used up, or nothing is left of it", () => {
    expect(slide([8, 0], [10, 2], [0, 0], [10, 10], { x: -10, y: 10 })).toMatchObject({ a: [0, 0], b: [10, 10] });
    expect(slide([8, 0], [10, 2], [0, 0], [10, 10], { x: 5, y: -5 })).toMatchObject({ a: [10, 0], b: [10, 0] });
  });

  it("goes along with an end that has nothing to follow", () => {
    expect(slide([0, 0], [4, 0], null, null, { x: 1, y: 3 })).toEqual({ a: [0, 3], b: [4, 3], shift: { x: 0, y: 3 } });
  });
});

describe("an arc whose ends are moved", () => {
  const arc = { shape: "arc" as const, points: [[0, 0], [1, 1], [2, 0]] as const };
  it("is scaled and turned to reach them", () => {
    expect(stretched(arc, undefined, [4, 0]).points).toEqual([[0, 0], [2, 2], [4, 0]]);
    expect(stretched(arc, undefined, [0, 2]).points).toEqual([[0, 0], [-1, 1], [0, 2]]);
    expect(stretched(arc, [1, 0], [3, 0]).points).toEqual([[1, 0], [2, 1], [3, 0]]);
  });
});

describe("the board outline", () => {
  it("stays closed when an edge is dragged: the board gets wider", () => {
    select("a2");
    drag([150, 120], [160.2, 123]); // on the grid: 160
    expect(steps()).toEqual(["Move a line"]);
    expect(last()).toEqual({ a2: { points: [[160, 100], [160, 130]] }, a1: { points: [[100, 100], [160, 100]] }, a3: { points: [[100, 130], [160, 130]] } });
    c.editor.undo();
    expect([line("a1"), line("a2")]).toEqual([[[100, 100], [150, 100]], [[150, 100], [150, 130]]]);
  });

  it("is moved as it is when nothing follows, or when all of it is", () => {
    c.setPrefs({ follow: false });
    select("a2");
    drag([150, 120], [160, 123]);
    expect(last()).toEqual({ a2: { points: [[160, 103], [160, 133]] } });
    c.editor.undo();
    c.setPrefs({ follow: true });
    select("a1", "a2", "a3", "a4");
    expect(c.editor.nudge(1, 2)).toBe(true);
    expect(last()).toMatchObject({ a1: { points: [[100.5, 101], [150.5, 101]] }, a4: { points: [[100.5, 131], [100.5, 101]] } });
  });

  it("takes along what is joined to the ends of several lines", () => {
    select("a1", "a2");
    drag([120, 100], [120, 98]);
    expect(last()).toEqual({ a1: { points: [[100, 98], [150, 98]] }, a2: { points: [[150, 98], [150, 128]] }, a3: { points: [[100, 130], [150, 128]] }, a4: { points: [[100, 130], [100, 98]] } });
  });

  it("has corners that two lines share", () => {
    select("a1");
    expect(c.editor.handles.map((h) => h.at)).toEqual([{ x: 100, y: 100 }, { x: 150, y: 100 }]);
    drag([100, 100], [98, 97]);
    expect(last()).toEqual({ a1: { points: [[98, 97], [150, 100]] }, a4: { points: [[100, 130], [98, 97]] } });
    expect(steps()).toEqual(["Reshape a line"]);
  });

  it("gets a corner more, and loses it again", () => {
    select("a1");
    const grip = c.editor.cornerSpot(at("a1"), { x: 120, y: 100.4 })!;
    expect(grip.at).toEqual({ x: 120, y: 100 });
    c.editor.addCorner(at("a1"), grip);
    expect(last()).toEqual({ a1: { points: [[100, 100], [120, 100]] }, add_graphic: { shape: "line", points: [[120, 100], [150, 100]], width: 0.05, layer: "Edge.Cuts" } });
    select("a1");
    drag([120, 100], [120, 95]); // the new corner: both lines go there
    const { a1, ...added } = last();
    expect([a1, ...Object.values(added)]).toEqual([{ points: [[100, 100], [120, 95]] }, { points: [[120, 95], [150, 100]] }]);
    const corner = c.editor.handles.find((h) => h.at.x === 120)!.grip as Exclude<typeof grip, string>;
    c.editor.withoutCorner(at("a1"), corner)!();
    expect(last()).toEqual({ a1: { points: [[100, 100], [150, 100]] }, remove_graphic: {} });
    // Where three meet, or an arc, there is no one line that they could become.
    open((d) => void Object.assign(d.outline.graphics[1]!, { kind: "arc", points: [{ x: 150, y: 100 }, { x: 155, y: 115 }, { x: 150, y: 130 }] }));
    select("a1");
    expect(c.editor.withoutCorner(at("a1"), { ...corner, k: 1 })).toBeNull();
  });

  it("bends an arc along with the line it ends in", () => {
    open((d) => void Object.assign(d.outline.graphics[1]!, { kind: "arc", points: [{ x: 150, y: 100 }, { x: 165, y: 115 }, { x: 150, y: 130 }] }));
    select("a1");
    drag([120, 100], [120, 90]); // from 30 to 40 mm between its ends: a half circle still
    expect(last()).toEqual({ a1: { points: [[100, 90], [150, 90]] }, a2: { points: [[150, 90], [170, 110], [150, 130]] }, a4: { points: [[100, 130], [100, 90]] } });
  });

  it("loses a line that is used up", () => {
    select("a1");
    drag([150, 100], [100, 100]);
    expect(last()).toEqual({ remove_graphic: {}, a2: { points: [[100, 100], [150, 130]] } });
  });
});

describe("zones and other drawings", () => {
  const outline = () => c.live.zone(at("e1")).outline;

  it("have a handle on every corner and edge, and stay valid", () => {
    select("e1");
    expect(c.editor.handles).toHaveLength(8);
    drag([149, 129], [140, 120]);
    expect(outline()).toEqual([[101, 101], [149, 101], [140, 120], [101, 129]]);
    c.editor.undo();
    drag([149, 115], [140, 118]); // the middle of its right edge
    expect(outline()).toEqual([[101, 101], [140, 101], [140, 129], [101, 129]]);
    c.editor.undo();
    drag([149, 101], [149, 129]); // onto the next corner: one less
    expect(outline()).toEqual([[101, 101], [149, 129], [101, 129]]);
    c.editor.undo();
    drag([101, 101], [160, 120]);
    expect(says).toHaveBeenLastCalledWith("That isn't possible: the outline crosses itself.");
    expect([outline(), steps()]).toEqual([[[101, 101], [149, 101], [149, 129], [101, 129]], []]);
  });

  it("lose their copper when they are changed, and get it back with undo", () => {
    expect(c.scene.pours).toHaveLength(1);
    select("e1");
    c.editor.nudge(1, 0);
    expect([c.scene.pours.length, c.live.unfilled(), c.live.filling.outdated]).toEqual([0, [at("e1")], false]); // there is no copper left that could be out of date
    c.editor.undo();
    expect([c.scene.pours.length, c.live.unfilled(), c.live.filling.outdated]).toEqual([1, [], false]);
  });

  it("are turned and flipped as KiCad does it", () => {
    select("e1");
    c.editor.rotate(90); // around (125, 115): (-24, -14) becomes (-14, 24)
    expect(outline()[0]).toEqual([111, 139]);
    c.editor.undo();
    c.editor.flip();
    expect(last()).toEqual({ e1: { outline: [[149, 101], [101, 101], [101, 129], [149, 129]], layers: ["F.Cu"] } });
    c.editor.undo();
    select("b1");
    c.editor.rotate(90);
    c.editor.flip();
    expect(c.live.text(at("b1"))).toMatchObject({ x: 125, y: 127, rotation: 270, mirrored: true, layer: "B.SilkS" });
    select("b2");
    c.editor.flip();
    expect(last()).toEqual({ b2: { points: [[105, 125], [104, 125]], layer: "B.SilkS" } });
    select("a1", "a2", "a3", "a4");
    c.editor.flip(); // no side to go to: left and right change places
    expect(last()).toEqual({ a1: { points: [[150, 100], [100, 100]] }, a2: { points: [[100, 100], [100, 130]] }, a3: { points: [[150, 130], [100, 130]] }, a4: { points: [[150, 130], [150, 100]] } });
  });

  it("take a new size from their handles", () => {
    select("b2");
    drag([106, 125], [108, 125]);
    expect(last()).toEqual({ b2: { points: [[105, 125], [108, 125]] } });
    open((d) => void d.graphics.push({ kind: "rect", points: [{ x: 110, y: 120 }, { x: 116, y: 124 }], layer: "F.SilkS", width: 0.1, filled: false, id: id("b3"), locked: false }));
    select("b3");
    drag([116, 120], [118, 119]); // top right
    expect(last()).toEqual({ b3: { points: [[110, 119], [118, 124]] } });
    drag([110, 121.5], [107, 100]); // the left edge
    expect(last()).toEqual({ b3: { points: [[107, 119], [118, 124]] } });
    c.editor.moveCorner(at("b3"), 2, { y: 119 });
    expect(says).toHaveBeenLastCalledWith("That isn't possible: the rectangle has no size.");
  });

  it("can be copied, as they are now", () => {
    select("e1", "b1", "b2");
    c.editor.lock(true);
    c.pointAt(125, 115);
    c.editor.duplicate();
    expect(c.state.carrying).toBe("Copy 3 objects");
    c.editor.carryTo(130, 125);
    c.editor.drop();
    expect(last()).toEqual({
      add_zone: expect.objectContaining({ outline: [[106, 111], [154, 111], [154, 139], [106, 139]], layers: ["B.Cu"], net: "GND", clearance: 0.5, islands: "always" }),
      add_text: { text: "VIA REF A", x: 130, y: 137, layer: "F.SilkS", width: 1, height: 1, thickness: 0.15, rotation: 0, align: "center", valign: "center" },
      add_graphic: { shape: "circle", points: [[110, 135], [111, 135]], width: 0.1, layer: "F.SilkS" },
    });
    expect(c.state.selection).toHaveLength(3);
    expect(c.state.selection.some((i) => c.scene.locked[i])).toBe(false);
  });

  it("aren't touched when they are locked, or when their edges aren't known", () => {
    open((d) => {
      d.zones[0]!.arcs = true;
      d.texts![0]!.locked = true;
    });
    select("e1");
    expect(c.editor.handles).toEqual([]);
    c.editor.rotate(90);
    expect(says).toHaveBeenLastCalledWith("A shape with rounded edges can only be moved. Turning or flipping it isn't possible yet.");
    c.editor.duplicate();
    expect(says).toHaveBeenLastCalledWith("A shape with rounded edges can't be duplicated yet: VIA knows its edges as short lines only.");
    c.editor.nudge(1, 0);
    expect(steps()).toEqual(["Move a zone"]);
    select("b1");
    c.editor.remove();
    expect(says).toHaveBeenLastCalledWith("This text is locked. Unlock it in its properties first.");
  });

  it("set several properties at once, and refuse a shape that can't be", () => {
    c.editor.editOwn([at("a1"), at("a2")], { width: 0.1 }, "line width");
    expect([steps(), last()]).toEqual([["Edit 2 drawings: line width"], { a1: { width: 0.1 }, a2: { width: 0.1 } }]);
    c.editor.editOwn([at("e1")], { holes: [[[90, 90], [91, 90], [91, 91]]] }, "cut-out");
    expect(says).toHaveBeenLastCalledWith("That isn't possible: a cut-out has to lie inside the outline.");
    expect(steps()).toHaveLength(1);
  });
});

it("says what an old file can't keep", () => {
  open((d) => void (d.source.format_version = "20171130"));
  select("a1");
  c.editor.lock(true);
  expect([steps(), c.editor.canLock(at("a1")), c.editor.canLock(at("b1"))]).toEqual([[], false, false]);
  select("e1");
  c.pointAt(125, 115);
  c.editor.duplicate();
  c.editor.drop();
  const [copy] = c.editor.history.transactions[0]!.changes as [Edit];
  expect(Object.keys(copy.after)).not.toContain("islands");
});
