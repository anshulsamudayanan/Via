import type { PCBDesign } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { worldToScreen } from "@/lib/pcb/viewport";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import type { NewGraphic, NewText, NewZone } from "./board-objects";
import { StudioController } from "./controller";
import { DEFAULT_PREFS } from "./preferences";
import { KIND } from "./scene";

/*
 * Positions from tests/engineering/fixtures/via_reference_v8.kicad_pcb: the outline is four lines, 0.05 mm wide, from
 * (100, 100) to (150, 130); a GND zone with 0.5 mm corners inside them; "VIA REF A" at (125, 127) on F.SilkS, 1 x 1 x 0.15 mm.
 * The grid is 0.5 mm.
 */
const design = fixture as unknown as PCBDesign;
let c: StudioController;
const says = vi.fn();

function open(change: (d: PCBDesign) => void = () => undefined) {
  const d = structuredClone(design);
  change(d);
  c = new StudioController(openBoard(d), { ...DEFAULT_PREFS });
  c.resize(1000, 600, 1);
  c.setEditable(true);
  says.mockReset();
  c.editor.onNotice(says);
}
beforeEach(() => open());

const at = (x: number, y: number, more = {}) => {
  const [sx, sy] = worldToScreen(c.viewport!, x, y);
  return { id: 1, x: sx, y: sy, button: 0, additive: false, touch: false, ...more };
};
const move = (x: number, y: number, more = {}) => c.pointerMove(at(x, y, more));
const click = (x: number, y: number, more = {}) => {
  move(x, y, more);
  c.pointerDown(at(x, y, more));
  c.pointerUp(at(x, y, more));
};
const steps = () => c.editor.history.transactions.map((t) => t.label);
/** What the last step added. */
const added = <T = NewGraphic>() => c.editor.history.transactions.at(-1)!.changes.map((e) => e.after as T);
const selected = () => c.state.selection.map((i) => c.live.ownAt(i)!.now);
const net = (name: string) => c.scene.nets.findIndex((n) => n.name === name);

describe("drawing shapes", () => {
  it("draws a chain of lines at the chosen angles, as one step, and ends it with a second click at one place", () => {
    c.setActiveLayer("F.SilkS");
    c.setTool("line");
    click(110.1, 119.9);
    click(114.9, 120.3); // nearly level: it is
    click(117.2, 122.4); // 45 degrees: as far down as to the right
    expect([c.state.placed, steps()]).toEqual([3, []]);
    expect(c.drawing.measure).toMatchObject({ what: "Length", mm: [0] });
    click(117.4, 122.6);
    expect(added()).toEqual([
      { shape: "line", points: [[110, 120], [115, 120]], width: 0.1, layer: "F.SilkS" },
      { shape: "line", points: [[115, 120], [117.5, 122.5]], width: 0.1, layer: "F.SilkS" },
    ]);
    expect([steps(), c.state.placed, c.state.tool, selected()]).toEqual([["Draw 2 lines"], 0, "line", [expect.objectContaining({ shape: "line" }), expect.objectContaining({ shape: "line" })]]);
    c.editor.undo();
    expect(c.live.model.layers.find((l) => l.name === "F.SilkS")!.drawings.strokes).toEqual([]);
  });

  it("closes a chain at its first corner, and takes hold of corners that are there", () => {
    open((d) => {
      d.outline.graphics.splice(0, 1); // without its first line, the outline is open there
      for (const g of d.outline.graphics) g.width = 0.12; // KiCad would start with 0.05
    });
    const [from, to] = c.live.outline.gaps;
    expect([from, to].map((p) => [...p!]).sort()).toEqual([[100, 100], [150, 100]]);
    c.setActiveLayer("Edge.Cuts");
    c.setTool("line");
    click(100.1, 100.05); // nearer than the grid would take it: exactly on the end of the line there
    click(149.9, 100.1);
    c.escape(); // ends it, and keeps what was placed
    expect([steps(), added()]).toEqual([["Draw a line"], [{ shape: "line", points: [[100, 100], [150, 100]], width: 0.12, layer: "Edge.Cuts" }]]);
    expect([c.live.outline.closed, c.live.outline.area]).toEqual([true, 1500]);

    c.setPrefs({ corners: 0 });
    for (const [x, y] of [[110, 105], [120, 107], [115, 112], [110, 105]] as const) click(x, y);
    expect(added()).toHaveLength(3); // back at the first corner it is done by itself
    expect(added()[2]!.points).toEqual([[115, 112], [110, 105]]);
  });

  it("makes rectangles, circles and arcs of two or three clicks, or of a drag", () => {
    c.setActiveLayer("F.Cu");
    c.setTool("rect");
    c.pointerDown(at(110, 118));
    move(115, 120);
    move(119, 121);
    expect(c.drawing.measure).toEqual({ what: "Size", mm: [9, 3] });
    expect(c.drawing.preview.own).toHaveLength(1);
    c.pointerUp(at(119, 121));
    expect(added()).toEqual([{ shape: "rect", points: [[110, 118], [119, 121]], width: 0.2, layer: "F.Cu" }]);

    c.setPen({ filled: true, width: 0.35 });
    c.setTool("circle");
    click(125, 115);
    move(128, 119);
    expect(c.drawing.measure).toEqual({ what: "Diameter", mm: [10] });
    click(128, 119);
    expect(added()).toEqual([{ shape: "circle", points: [[125, 115], [128, 119]], width: 0.35, layer: "F.Cu", filled: true }]);

    c.setTool("arc");
    click(130, 120);
    click(140, 120);
    expect(c.drawing.preview.own).toEqual([]); // not a shape yet, only its ends
    click(135, 115);
    expect(added()).toEqual([{ shape: "arc", points: [[130, 120], [135, 115], [140, 120]], width: 0.35, layer: "F.Cu" }]);
    expect(steps()).toEqual(["Draw a rectangle", "Draw a circle", "Draw an arc"]);
  });

  it("refuses what has no size, and lets the last click be made again", () => {
    c.setTool("arc");
    click(130, 120);
    click(140, 120);
    click(135, 120); // in line with its ends
    expect([says.mock.lastCall, c.state.placed, steps()]).toEqual([["That isn't possible: the arc has no size."], 2, []]);
    click(135, 124);
    expect(steps()).toEqual(["Draw an arc"]);
  });

  it("writes a rectangle as four lines where KiCad 5 will read it", () => {
    open((d) => void (d.source.format_version = "20171130"));
    c.setActiveLayer("Edge.Cuts");
    c.setTool("rect");
    click(110, 110);
    click(114, 112);
    expect(added().map((g) => [g.shape, ...g.points.flat()])).toEqual([["line", 110, 110, 114, 110], ["line", 114, 110, 114, 112], ["line", 114, 112, 110, 112], ["line", 110, 112, 110, 110]]);
    expect(steps()).toEqual(["Draw a rectangle"]);
  });
});

describe("drawing zones", () => {
  it("makes a zone of the highlighted net, with what KiCad starts with, and goes to a copper layer for it", () => {
    c.setActiveLayer("F.SilkS");
    c.select([c.scene.ids.findIndex((_, i) => c.scene.kind[i] === KIND.pad && c.scene.labels[i] === "J1.1")]);
    c.setTool("zone"); // takes the net of what is selected
    expect([c.state.net, c.state.activeLayer]).toEqual([net("VCC"), "F.Cu"]);
    for (const [x, y] of [[132, 110], [146, 110], [146, 120], [132, 120]] as const) click(x, y);
    expect(steps()).toEqual([]);
    move(132.1, 110.1);
    expect(c.drawing.preview.closes).toBe(true);
    click(132.1, 110.1);
    expect([steps(), added<NewZone>()]).toEqual([["Add a zone"], [{
      outline: [[132, 110], [146, 110], [146, 120], [132, 120]], holes: [], layers: ["F.Cu"], net: "VCC", priority: 0, clearance: 0.5, min_thickness: 0.25,
      pad_connection: "thermal", thermal_gap: 0.5, thermal_bridge: 0.5, islands: "always", island_area: 0, smoothing: "none", smoothing_radius: 0,
    }]]);
    expect(selected()).toEqual([expect.objectContaining({ net: "VCC" })]);
    expect(c.live.unfilled()).toEqual(c.state.selection); // KiCad hasn't filled it yet
  });

  it("makes a keep-out area for what KiCad keeps out by default, without a net", () => {
    c.highlightNet(net("GND"));
    c.setTool("keepout");
    for (const [x, y] of [[112, 112], [116, 112], [116, 116]] as const) click(x, y);
    c.drawing.finish();
    expect([steps(), added<NewZone>()]).toEqual([["Add a keep-out area"], [{
      outline: [[112, 112], [116, 112], [116, 116]], holes: [], layers: ["F.Cu"], keepout: { tracks: false, vias: false, pads: false, copper_pour: true, footprints: true },
    }]]);
    expect(c.live.unfilled()).toEqual([]);
  });

  it("doesn't close an outline that crosses itself, and says so while it is drawn", () => {
    c.setPrefs({ corners: 0 });
    c.setTool("zone");
    for (const [x, y] of [[110, 118], [120, 118], [112, 124], [118, 124]] as const) click(x, y);
    // From the last corner back to the first, it would cross the second edge.
    expect(c.drawing.problem).toBe("the outline crosses itself");
    c.drawing.finish();
    expect([says.mock.lastCall, steps(), c.state.placed]).toEqual([["That isn't possible: the outline crosses itself."], [], 4]);
    c.editor.undo(); // takes the last corner back
    expect([c.state.placed, c.drawing.problem]).toEqual([3, "the outline crosses itself"]); // a click there would do it again
    move(112, 124);
    expect(c.drawing.problem).toBeNull();
    c.escape();
    expect([steps(), added<NewZone>()[0]!.outline]).toEqual([["Add a zone"], [[110, 118], [120, 118], [112, 124]]]);
  });

  it("forgets what isn't a shape yet when it is stopped", () => {
    c.setTool("zone");
    click(112, 112);
    click(116, 112);
    c.drawing.finish();
    expect([says.mock.lastCall, c.state.placed]).toEqual([["It needs at least three corners."], 2]);
    expect(c.opensMenu()).toBe(false); // a right click ends it
    expect([c.state.placed, steps(), c.state.tool, c.opensMenu()]).toEqual([0, [], "zone", true]);
    c.escape();
    expect(c.state.tool).toBe("select");
  });
});

describe("writing texts", () => {
  it("places what was typed, as large as the other texts of the layer, mirrored on the back", () => {
    c.setTool("text");
    expect(c.state.activeLayer).toBe("F.Cu");
    click(120, 120);
    expect([says.mock.lastCall, steps()]).toEqual([["Type the text first, in the row above the board."], []]);
    c.setPen({ text: " Rev B " });
    click(120.2, 119.9);
    expect(added<NewText>()).toEqual([{ text: "Rev B", x: 120, y: 120, layer: "F.Cu", width: 1.5, height: 1.5, thickness: 0.3, rotation: 0, align: "center", valign: "center" }]); // KiCad's size for copper
    c.setActiveLayer("F.SilkS");
    click(120, 122);
    expect([added<NewText>()[0], c.drawing.textSize.from]).toMatchObject([{ layer: "F.SilkS", width: 1, height: 1, thickness: 0.15 }, "most used on this layer"]);
    c.setActiveLayer("B.SilkS");
    c.setPen({ size: 2 });
    click(120, 124);
    expect(added<NewText>()[0]).toMatchObject({ layer: "B.SilkS", width: 2, height: 2, thickness: 0.2, mirrored: true });
    expect(steps()).toEqual(["Add a text", "Add a text", "Add a text"]);
  });

  it("begins no smaller than the project's rules allow", () => {
    open((d) => {
      d.texts = [];
      d.constraints.rules = { min_text_height: 1.2, min_text_thickness: 0.12 } as PCBDesign["constraints"]["rules"];
    });
    c.setTool("text");
    c.setActiveLayer("F.SilkS"); // where KiCad begins with 1 x 0.1
    expect(c.drawing.textSize).toMatchObject({ width: 1.2, height: 1.2, thickness: 0.12, from: "KiCad's default" });
    c.setPen({ size: 1 }); // as somebody wants it, but still with a line that can be made
    expect(c.drawing.textSize).toMatchObject({ height: 1, thickness: 0.12, from: "as typed" });
  });

  it("goes to another layer than the board outline", () => {
    c.setActiveLayer("Edge.Cuts");
    c.setTool("text");
    expect(c.state.activeLayer).toBe("F.SilkS");
    c.setTool("line");
    c.setActiveLayer("Edge.Cuts");
    expect(c.drawing.layers).toContain("Edge.Cuts");
    c.setTool("text");
    expect([c.drawing.layers.includes("Edge.Cuts"), c.drawing.layer]).toEqual([false, "F.SilkS"]);
  });
});

describe("around the tools", () => {
  it("draws with the keyboard alone, from the middle of the view", () => {
    c.setTool("rect");
    expect(c.drawing.nudge(1, 0)).toBe(true); // comes into view first
    const [x, y] = c.drawing.next!;
    expect([x % 0.5, y % 0.5]).toEqual([0, 0]);
    c.drawing.fix();
    for (let i = 0; i < 4; i++) c.drawing.nudge(1, 0);
    for (let i = 0; i < 2; i++) c.drawing.nudge(0, -1);
    c.drawing.fix();
    expect(added()[0]!.points).toEqual([[x, y], [x + 2, y - 1]]);
    c.setTool("select");
    expect(c.drawing.nudge(1, 0)).toBe(false);
  });

  it("ends when another tool is taken, something is picked up, or the board can't be edited any more", () => {
    const begin = () => {
      c.setTool("line");
      click(112, 118);
      click(115, 118);
    };
    begin();
    c.setTool("rect");
    expect([steps(), c.state.placed]).toEqual([["Draw a line"], 0]);
    begin();
    c.select([0]);
    c.editor.pickUp();
    expect([steps(), c.state.placed, c.state.tool]).toEqual([["Draw a line", "Draw a line"], 0, "select"]);
    c.editor.cancel();
    begin();
    c.setEditable(false);
    expect([steps().length, c.state.placed, c.state.tool]).toEqual([2, 0, "select"]);
    c.setTool("zone");
    expect(c.state.tool).toBe("select");
  });

  it("leaves the grid and the corners that are there alone while Ctrl is held", () => {
    c.setActiveLayer("Edge.Cuts");
    c.setTool("line");
    move(100.05, 100.03);
    expect(c.drawing.next).toEqual([100, 100]);
    move(100.05, 100.03, { free: true });
    expect(c.drawing.next).toEqual([expect.closeTo(100.05, 6), expect.closeTo(100.03, 6)]);
  });
});
