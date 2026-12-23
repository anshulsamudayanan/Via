import path from "node:path";

import type { PCBDesign, Point } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { worldToScreen } from "@/lib/pcb/viewport";
import { parseProject, projectBoards } from "@/test/engine";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { StudioController } from "./controller";
import type { Edit } from "./edits";
import { DEFAULT_PREFS } from "./preferences";
import { NO_SNAP } from "./motion";
import { bend, foothold, type Route, trackWidth, viaSize } from "./route";
import { exists, KIND, KIND_NAMES, netObjects, SHAPE } from "./scene";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb (positions in
 * editing.test.ts). The grid is 0.5 mm. A pour of GND covers the back from (101.5, 101.5) to (148.5, 128.5).
 */
const design = fixture as unknown as PCBDesign;
let c: StudioController;
const says = vi.fn();

/** Opens the board without the SIG track from R1.2 (110.825, 110) to the via at (118, 110), so there is something to route. */
function open(change: (d: PCBDesign) => void = () => undefined) {
  const d = structuredClone(design);
  d.tracks.splice(3, 1);
  change(d);
  c = new StudioController(openBoard(d), { ...DEFAULT_PREFS });
  c.resize(1000, 600, 1);
  c.setEditable(true);
  says.mockReset();
  c.editor.onNotice(says);
}
beforeEach(() => open());

const at = (x: number, y: number) => {
  const [sx, sy] = worldToScreen(c.viewport!, x, y);
  return { id: 1, x: sx, y: sy, button: 0, additive: false, touch: false };
};
const move = (x: number, y: number) => c.pointerMove(at(x, y));
const click = (x: number, y: number) => {
  move(x, y);
  c.pointerDown(at(x, y));
  c.pointerUp(at(x, y));
};
const net = (name: string) => c.scene.nets.findIndex((n) => n.name === name);
const find = (name: string) => c.scene.ids.findIndex((_, i) => `${KIND_NAMES[c.scene.kind[i]!]}:${c.scene.labels[i]}` === name);
const steps = () => c.editor.history.transactions.map((t) => t.label);
/** Tracks and vias of the last transaction, as numbers. */
const placed = (changes: readonly Edit[] = c.editor.history.transactions.at(-1)?.changes ?? []) => changes.map((e) => {
  if (e.kind === "add_track") return [e.after.layer, e.after.start!.x, e.after.start!.y, e.after.end!.x, e.after.end!.y];
  return e.kind === "add_via" ? ["via", e.after.x, e.after.y] : [e.kind];
});
const pathOf = (r: Route) => r.path.map(({ start, end }) => [start.x, start.y, end.x, end.y]);
const route = () => c.routing.route!;

describe("the way of a track", () => {
  it("turns once, at the angles that were chosen", () => {
    const way = (...[x, y, corners, second]: [number, number, Parameters<typeof bend>[2], boolean?]) => bend({ x: 0, y: 0 }, { x, y }, corners, second).slice(1, -1).map((p) => [p.x, p.y]);
    expect([way(10, 4, 45), way(10, 4, 45, true), way(-3, 8, 45), way(-3, 8, 45, true)]).toEqual([[[6, 0]], [[4, 4]], [[0, 5]], [[-3, 3]]]);
    expect([way(10, 4, 90), way(10, 4, 90, true), way(10, 4, 0)]).toEqual([[[10, 0]], [[0, 4]], []]);
    expect([way(10, 0, 45), way(5, -5, 45), way(0, 5, 90)]).toEqual([[], [], []]); // straight there
  });

  it("goes on in the direction it came from, or the other way round when told to", () => {
    c.setTool("route");
    click(110.825, 110);
    click(113, 108); // from a pad: straight first, then at 45 degrees
    expect(route().legs.map((l) => [l.start.x, l.start.y, l.end.x, l.end.y])).toEqual([[110.825, 110, 111, 110], [111, 110, 113, 108]]);
    move(118, 105); // on at 45 degrees for 3, then straight for 2
    expect(pathOf(route())).toEqual([[113, 108, 116, 105], [116, 105, 118, 105]]);
    c.routing.swap();
    expect(pathOf(route())).toEqual([[113, 108, 115, 108], [115, 108, 118, 105]]);
    c.setPrefs({ corners: 0 });
    expect(pathOf(route())).toEqual([[113, 108, 118, 105]]);
  });

  it("takes the other way when only that one is free", () => {
    open((d) => d.vias.push({ ...d.vias[0]!, id: "v", net: "VCC", position: { x: 113, y: 110.3 } }));
    c.setTool("route");
    click(110.825, 110);
    move(115, 112.175); // straight along y = 110 it would run into the via
    expect(pathOf(route())).toEqual([[110.825, 110, 112.825, 112], [112.825, 112, 115, 112]]);
    expect([route().conflict, c.routing.problem]).toEqual([null, null]);
    c.routing.swap();
    expect([pathOf(route()), c.routing.problem]).toEqual([[[110.825, 110, 113, 110], [113, 110, 115, 112]], "Touches a via (VCC)"]);
    c.routing.swap();
    expect(c.routing.problem).toBeNull();
  });
});

describe("drawing a track", () => {
  it("begins at a pad's middle, shows its net, and ends at copper of the net", () => {
    c.setTool("route");
    click(110.6, 110.2); // anywhere on R1.2
    expect([c.state.route, c.state.net, c.state.activeLayer]).toEqual([{ net: "SIG", via: null, clicks: 0 }, net("SIG"), "F.Cu"]);
    expect(route().guide).toEqual({ x: 118, y: 110 }); // the via is the nearest copper that it isn't connected to
    move(114.1, 109.9);
    expect([route().end, route().length]).toEqual([{ x: 114, y: 110 }, expect.closeTo(3.175, 9)]);
    move(118.1, 110.1); // off the grid, but on the via
    expect([route().target, route().guide]).toEqual([find("via:SIG"), null]);
    click(118.1, 110.1);
    expect([c.routing.route, c.state.route, c.state.net, steps()]).toEqual([null, null, null, ["Route SIG"]]);
    expect(placed()).toEqual([["F.Cu", 110.825, 110, 118, 110]]);
    expect(c.editor.history.transactions[0]!.changes[0]!.after).toMatchObject({ width: 0.3, net: "SIG" });
    expect(c.editor.connectivity.missing).toEqual([]);
    c.editor.undo();
    expect(c.editor.connectivity.missing).toHaveLength(1);
  });

  it("makes one track of clicks in a line, and ends with a second click at one place", () => {
    c.setTool("route");
    click(110.825, 110);
    click(112, 110);
    click(114, 110);
    click(114, 112);
    expect([c.state.route?.clicks, steps()]).toEqual([3, []]);
    click(114, 112);
    expect([placed(), c.state.route]).toEqual([[["F.Cu", 110.825, 110, 114, 110], ["F.Cu", 114, 110, 114, 112]], null]);
    // The tool stays on for the next one. A click that leads nowhere places nothing.
    expect(c.state.tool).toBe("route");
    click(114, 112);
    click(114, 112);
    expect([steps(), c.state.route?.clicks]).toEqual([["Route SIG"], 0]);
  });

  it("begins at a track's end or anywhere on it, with its width", () => {
    c.setTool("route");
    c.setSizes({ trackWidth: null });
    click(125.2, 105.1); // on VCC along y = 105
    expect([route().start.at, route().style.width, c.state.route?.net]).toEqual([{ x: 125, y: 105 }, 0.25, "VCC"]);
    move(127, 105); // back along it: nothing to come to
    expect(route().target).toBeNull();
    c.escape();
    expect([c.routing.route, steps()]).toEqual([null, []]);
    click(139.9, 105.1); // near the corner at (140, 105)
    expect(route().start.at).toEqual({ x: 140, y: 105 });
    move(143, 105);
    expect(pathOf(route())).toEqual([[140, 105, 143, 105]]);
  });

  it("leaves out what would only double a track of the net", () => {
    const draw = (width: number, ...points: [number, number][]) => {
      open();
      c.setTool("route");
      c.setSizes({ trackWidth: width });
      for (const [x, y] of points) click(x, y);
      c.routing.finish();
      return placed();
    };
    // Along VCC, which is 0.25 wide at y = 105, and then away from it.
    expect(draw(0.25, [120, 105], [125, 105], [125, 107])).toEqual([["F.Cu", 125, 105, 125, 107]]);
    expect(draw(0.3, [120, 105], [125, 105], [125, 107])).toEqual([["F.Cu", 120, 105, 125, 105], ["F.Cu", 125, 105, 125, 107]]);
    expect(says).not.toHaveBeenCalled();
    expect(draw(0.2, [120, 105], [125, 105])).toEqual([]);
    expect([steps(), says.mock.calls]).toEqual([[], [["There is a track of this net already."]]]);
  });

  it("begins anywhere with the highlighted net, or else in a pour, and otherwise says how", () => {
    c.setTool("route");
    click(149, 122);
    expect(says.mock.calls).toEqual([["Begin on a pad, a via or a track. To begin anywhere else, highlight a net first."]]);
    c.pointerDown(at(149, 122));
    c.pointerMove(at(149, 124)); // a drag says it once as well
    c.pointerUp(at(149, 124));
    expect(says).toHaveBeenCalledTimes(2);
    click(130, 122);
    expect([c.state.route?.net, route().layer, route().start.at]).toEqual(["GND", "B.Cu", { x: 130, y: 122 }]);
    c.escape();
    c.setActiveLayer("F.Cu");
    c.highlightNet(net("VCC"));
    click(130, 122);
    expect([c.state.route?.net, route().layer]).toEqual(["VCC", "F.Cu"]);
    c.escape();
    expect(c.state.net).toBe(net("VCC")); // highlighted as before
  });

  it("can be drawn in one go with the button held", () => {
    c.setTool("route");
    c.pointerDown(at(110.825, 110));
    move(113, 110);
    move(118, 110);
    c.pointerUp(at(118, 110));
    expect(placed()).toEqual([["F.Cu", 110.825, 110, 118, 110]]);
  });

  it("keeps what was clicked on Escape and a right click, and takes back the last click with undo", () => {
    for (const stop of [() => c.escape(), () => expect(c.opensMenu()).toBe(false), () => c.setTool("select")]) {
      open();
      c.setTool("route");
      click(110.825, 110);
      click(113, 110);
      click(113, 112);
      c.editor.undo();
      expect([c.state.route?.clicks, route().last]).toEqual([1, { x: 113, y: 110 }]);
      move(114, 114);
      stop();
      expect([placed(), c.state.route]).toEqual([[["F.Cu", 110.825, 110, 113, 110]], null]);
    }
    c.setTool("route");
    click(110.825, 110);
    c.editor.undo(); // the click that it began with
    expect([c.state.route, steps()]).toEqual([null, ["Route SIG"]]);
  });

  it("is kept when something else is done meanwhile", () => {
    c.setTool("route");
    click(110.825, 110);
    click(113, 110);
    c.select([find("component:H1")]);
    c.editor.rotate(90);
    expect(steps()).toEqual(["Route SIG", "Rotate H1"]);
    click(110.825, 110);
    click(110.825, 112);
    c.editor.place("Resistor_SMD:R_0603_1608Metric");
    expect([steps(), c.state.carrying, c.state.tool]).toEqual([["Route SIG", "Rotate H1", "Route SIG"], "Add R2", "select"]);
  });

  it("stops at the last click while the pointer is away", () => {
    c.setTool("route");
    click(110.825, 110);
    move(114, 110);
    c.pointerLeave();
    expect([route().path, route().end]).toEqual([[], { x: 110.825, y: 110 }]);
  });

  it("isn't for people who only look at the board", () => {
    c.setEditable(false);
    c.setTool("route");
    c.setTool("via");
    expect(c.state.tool).toBe("select");
    c.setEditable(true);
    c.setTool("route");
    click(110.825, 110);
    click(113, 110);
    c.setEditable(false);
    expect([c.state.tool, c.routing.route, steps(), c.routing.beginHere()]).toEqual(["select", null, [], false]);
  });
});

describe("vias on pads", () => {
  it("go to the middle of a small one, and side by side on a large one", () => {
    c.setTool("via");
    click(110.6, 110.3);
    expect(placed()).toEqual([["via", 110.825, 110]]); // R1.2 is 0.8 x 0.95
    open((d) => {
      d.components.find((f) => f.reference === "R1")!.pads[1]!.size = { x: 3, y: 3 };
    });
    c.setTool("via");
    for (const [x, y] of [[111.6, 111.1], [111.6, 109.1], [110.83, 110.01]] as const) click(x, y);
    expect(c.editor.history.transactions.map((t) => placed(t.changes))).toEqual([[["via", 111.5, 111]], [["via", 111.5, 109]], [["via", 110.825, 110]]]);
    click(112.3, 110); // the next grid point, 112.5, is beside the pad: its middle, which has a via now
    expect(says.mock.lastCall![0]).toMatch(/^There is a hole here already/);
  });
});

describe("keeping clear", () => {
  it("refuses a click that would be too close to something, and says to what", () => {
    c.setTool("route");
    click(110.825, 110);
    move(110.825, 105.5); // VCC along y = 105: 0.5 less 0.15 and 0.125
    expect(c.routing.problem).toBeNull();
    move(114, 105.4); // on the grid at 105.5
    expect(c.routing.problem).toBeNull();
    c.setSizes({ trackWidth: 0.5 }); // 0.5 less 0.25 and 0.125
    expect(c.routing.problem).toBe("Too close to a track on F.Cu (VCC): 0.125 mm, 0.200 mm needed");
    click(114, 105.4);
    expect([says.mock.calls, c.state.route?.clicks]).toEqual([[["Too close to a track on F.Cu (VCC): 0.125 mm, 0.200 mm needed."]], 0]);
    c.setPrefs({ keepClear: false });
    click(114, 105.4);
    expect([says.mock.calls.length, c.state.route?.clicks]).toEqual([1, 1]);
  });
});

describe("vias and layers", () => {
  it("goes on on the other side after a via", () => {
    c.setTool("route");
    click(110.825, 110);
    move(114, 108);
    c.routing.toggleVia();
    expect(c.state.route).toEqual({ net: "SIG", via: "B.Cu", clicks: 0 });
    click(114, 108);
    expect([c.state.route, c.state.activeLayer, route().vias]).toEqual([{ net: "SIG", via: null, clicks: 1 }, "B.Cu", [{ x: 114, y: 108, diameter: 0.6, drill: 0.3 }]]);
    click(118, 110); // the via there reaches both sides
    expect(placed()).toEqual([["F.Cu", 110.825, 110, 112, 110], ["F.Cu", 112, 110, 114, 108], ["B.Cu", 114, 108, 116, 108], ["B.Cu", 116, 108, 118, 110], ["via", 114, 108]]);
    expect(c.editor.connectivity.missing).toEqual([]);
  });

  it("changes layers without a via where the copper is on both", () => {
    c.setTool("route");
    click(140, 117.54); // J1.2, through-hole, GND
    c.setActiveLayer("B.Cu");
    expect([route().layer, route().via, c.state.activeLayer]).toEqual(["B.Cu", null, "B.Cu"]);
    click(143, 117.54);
    c.setActiveLayer("F.Cu"); // from here it takes one
    expect([route().layer, route().via, c.state.activeLayer]).toEqual(["B.Cu", "F.Cu", "B.Cu"]);
    c.setActiveLayer("B.Cu"); // changed one's mind
    expect(route().via).toBeNull();
    c.setActiveLayer("F.SilkS"); // no copper there
    expect(route().layer).toBe("B.Cu");
  });

  it("puts a via into the pad that it begins on and goes on from there", () => {
    c.setTool("route");
    click(110.825, 110);
    c.routing.toggleVia();
    click(110.825, 110);
    expect([c.state.route, c.state.activeLayer]).toEqual([{ net: "SIG", via: null, clicks: 1 }, "B.Cu"]);
    c.routing.back();
    expect([c.state.activeLayer, route().vias]).toEqual(["F.Cu", []]);
  });

  it("keeps holes of one route apart, too", () => {
    c.setTool("route");
    c.setPrefs({ grid: 0.1 });
    click(110.825, 110);
    c.routing.toggleVia();
    click(114, 108);
    c.routing.toggleVia();
    move(114.5, 108); // 0.5 less two holes of 0.15
    expect(c.routing.problem).toBe("Too close to the hole of the via before: 0.200 mm, 0.250 mm needed between holes");
    move(114.6, 108);
    expect(c.routing.problem).toBeNull();
  });

  it("places vias by themselves, on copper or with the highlighted net", () => {
    c.setTool("via");
    click(149, 122);
    expect(says).toHaveBeenLastCalledWith("A via needs a net: place it on copper, or highlight a net first.");
    move(125.1, 105.1);
    expect(c.routing.spot).toMatchObject({ x: 125, y: 105, net: net("VCC"), size: { diameter: 0.6, drill: 0.3 }, conflict: null });
    click(125.1, 105.1);
    click(125.1, 105.1); // there is one now
    expect([steps(), placed(), says.mock.lastCall]).toEqual([["Add a via to VCC"], [["via", 125, 105]], ["There is a hole here already: a via (VCC)."]]);
    c.pointerLeave();
    expect(c.routing.spot).toBeNull();
    open((d) => (d.layers = d.layers.filter((l) => l.name !== "B.Cu")));
    c.setTool("via");
    expect([c.state.tool, says.mock.lastCall]).toEqual(["select", ["This board has a single copper layer, so a via would lead nowhere."]]);
  });
});

describe("with the keyboard", () => {
  it("begins at the copper under the pointer, or at what is selected", () => {
    c.setTool("route");
    expect(c.routing.beginHere()).toBe(false);
    move(118, 110);
    expect(c.routing.beginHere()).toBe(true);
    expect(route().start.at).toEqual({ x: 118, y: 110 });
    c.escape();
    c.pointerLeave();
    c.select([c.live.find("a1f0b6a4-0000-4000-8000-0000000000c8")!]); // GND on the back, up to (125, 117.54)
    expect(c.routing.beginHere()).toBe(true);
    expect([route().start.at, route().layer]).toEqual([{ x: 125, y: 117.54 }, "B.Cu"]);
  });

  it("moves the end by grid steps, past copper that attracts it", () => {
    c.setTool("route");
    c.select([find("pad:R1.2")]);
    c.routing.beginHere();
    expect(c.routing.nudge(1, 0)).toBe(true);
    expect(route().end).toEqual({ x: 111.5, y: 110 }); // onto the grid, and off the pad's middle
    for (let k = 0; k < 13; k++) c.routing.nudge(1, 0);
    expect([route().end, route().target]).toEqual([{ x: 118, y: 110 }, find("via:SIG")]);
    c.routing.nudge(1, 0);
    expect([route().end, route().target]).toEqual([{ x: 118.5, y: 110 }, null]);
    c.routing.nudge(0, -1);
    c.routing.fix();
    c.routing.fix(); // again at the same place: done
    expect(placed()).toEqual([["F.Cu", 110.825, 110, 118, 110], ["F.Cu", 118, 110, 118.5, 109.5]]);
    expect(c.routing.nudge(1, 0)).toBe(false);
  });
});

describe("sizes", () => {
  const sizes = (of: string, piece: string | null = null) => [trackWidth(c.live, net(of), piece === null ? null : c.live.find(`a1f0b6a4-0000-4000-8000-0000000000${piece}`)!, null), viaSize(c.live, net(of), null)];

  it("come from the net's class, the net, the board or KiCad, in this order", () => {
    expect(sizes("SIG")).toEqual([{ width: 0.3, from: "most used on this net" }, { diameter: 0.6, drill: 0.3, from: "most used on this net" }]);
    expect(sizes("VCC")).toEqual([{ width: 0.25, from: "most used on this net" }, { diameter: 0.6, drill: 0.3, from: "most used on this board" }]);
    expect(sizes("VCC", "c8")[0]).toEqual({ width: 0.5, from: "as the track it begins on" });
    open((d) => {
      const none = { name: "", clearance: null, track_width: null, via_diameter: null, via_drill: null, nets: [] };
      d.constraints.net_classes = [{ ...none, name: "Default", track_width: 0.2 }, { ...none, name: "power", track_width: 1, via_diameter: 0.8, via_drill: 0.4, nets: ["VCC"] }];
      d.nets.push({ code: 9, name: "NEW" });
    });
    expect(sizes("VCC")).toEqual([{ width: 1, from: "net class power" }, { diameter: 0.8, drill: 0.4, from: "net class power" }]);
    expect(sizes("SIG")).toEqual([{ width: 0.2, from: "net class Default" }, { diameter: 0.6, drill: 0.3, from: "most used on this net" }]);
    open((d) => {
      d.nets.push({ code: 9, name: "NEW" });
      d.tracks = d.tracks.slice(0, 3);
    });
    expect(sizes("NEW")).toEqual([{ width: 0.25, from: "most used on this board" }, { diameter: 0.6, drill: 0.3, from: "most used on this board" }]);
    open((d) => (d.tracks = d.vias = []));
    expect(sizes("VCC")).toEqual([{ width: 0.2, from: "KiCad's default" }, { diameter: 0.6, drill: 0.3, from: "KiCad's default" }]);
  });

  it("can be typed, also while a track is being drawn", () => {
    c.setTool("route");
    click(110.825, 110);
    click(112, 110);
    c.setSizes({ trackWidth: 0.4, viaSize: { diameter: 1, drill: 0.5 } });
    c.routing.toggleVia();
    click(114, 110);
    c.escape();
    expect(c.editor.history.transactions[0]!.changes.map((e) => e.after)).toEqual([
      { start: { x: 110.825, y: 110 }, end: { x: 112, y: 110 }, width: 0.3, layer: "F.Cu", net: "SIG" },
      { start: { x: 112, y: 110 }, end: { x: 114, y: 110 }, width: 0.4, layer: "F.Cu", net: "SIG" },
      { x: 114, y: 110, diameter: 1, drill: 0.5, net: "SIG" },
    ]);
  });
});

/*
 * Real boards pass KiCad's design rule check. So a net's tracks and vias can be taken away and drawn again where they
 * were, each from copper that is there already, without anything being refused. The tool goes from the middle of pads and
 * tracks. Where the original doesn't, the way is another one, and may be too close to something.
 */
describe.skipIf(!projectBoards.length)("real boards", () => {
  // KiCad's versions differ in how they write a board, which the parity tests are about.
  const latest = projectBoards.filter((b) => b.includes("_9.")).map((b) => [path.basename(b, ".kicad_pcb"), b] as const);
  it.each(latest.length ? latest : [["(not fetched)", ""] as const])("%s: whole nets are routed again, click by click", (_name, file) => {
    c = new StudioController(openBoard(parseProject(file)), { ...DEFAULT_PREFS, snapToGrid: false });
    c.resize(1000, 600, 1);
    c.setEditable(true);
    says.mockReset();
    c.editor.onNotice(says);
    // Close enough that nothing next to the pointer attracts it.
    for (let k = 0; k < 40; k++) c.wheel(500, 300, -1000, false);
    const { scene: s, live, routing, editor } = c;
    const isAt = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y) < 1e-3;
    const isCopper = (i: number) => s.kind[i] === KIND.track || s.kind[i] === KIND.via;
    const done = { exact: 0, other: 0, refused: 0 };
    for (let n = 0; n < s.nets.length && editor.history.cursor < 400; n++) {
      const pieces = [...netObjects(s, n)].filter(isCopper);
      if (!pieces.length || pieces.some((i) => s.kind[i] === KIND.track && s.shape[i] !== SHAPE.capsule)) continue;
      const before = { ...s.nets[n]!, step: editor.history.cursor };
      const tracks = pieces.filter((i) => s.kind[i] === KIND.track).map((i) => live.track(i));
      const vias = pieces.filter((i) => s.kind[i] === KIND.via).map((i) => live.via(i));
      const own = ({ x, y }: Point, layer: string) => c.copperAt(x, y).filter((i) => s.net[i] === n && live.copper.on(i) & live.copper.layers([layer]));
      const exact = tracks.every((t) => [t.start, t.end].every((p) => own(p, t.layer).every((i) => isAt(foothold(live, i, p.x, p.y, NO_SNAP, c.tolerance)!.at, p))));
      c.select(pieces);
      editor.remove();
      for (let more = true; more && !says.mock.calls.length;) {
        more = false;
        for (const t of [...tracks]) {
          const [from, to] = own(t.start, t.layer).length ? [t.start, t.end] : [t.end, t.start];
          if (!own(from, t.layer).length) continue;
          more = true;
          tracks.splice(tracks.indexOf(t), 1);
          const via = vias.findIndex((v) => isAt(v, to));
          c.setTool("route");
          c.setActiveLayer(t.layer);
          c.setSizes({ trackWidth: t.width, viaSize: vias[via] ?? null });
          routing.click(from.x, from.y);
          if (via >= 0) {
            routing.toggleVia();
            vias.splice(via, 1);
          }
          routing.click(to.x, to.y);
          if (routing.route) routing.finish();
        }
        for (const v of [...vias]) {
          if (!live.stack.some((l) => own(v, l).length)) continue;
          more = true;
          vias.splice(vias.indexOf(v), 1);
          c.setTool("via");
          c.setSizes({ viaSize: v });
          routing.click(v.x, v.y);
        }
      }
      c.setTool("select");
      if (says.mock.calls.length) {
        expect([s.nets[n]!.name, exact]).toEqual([s.nets[n]!.name, false]);
        says.mockReset();
        editor.goTo(before.step);
        done.refused++;
        continue;
      }
      done[exact ? "exact" : "other"]++;
      const now = s.nets[n]!;
      expect([now.name, tracks, vias, now.vias, editor.connectivity.missing]).toEqual([before.name, [], [], before.vias, []]);
      if (exact) expect(Math.abs(now.length - before.length)).toBeLessThan(1e-3);
    }
    expect(s.ids.filter((_, i) => exists(s, i) && isCopper(i) && editor.clearance.of(i))).toEqual([]);
    expect(editor.connectivity.shorts).toEqual([]);
    expect(done.exact).toBeGreaterThan(0);
    expect(done.refused).toBeLessThanOrEqual(2);
  }, 60_000);
});
