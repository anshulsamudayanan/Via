import type { PCBDesign } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { drawBoard } from "@/lib/pcb/renderer";
import { worldToScreen } from "@/lib/pcb/viewport";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { type PointerInput, StudioController } from "./controller";
import { boardMessages } from "./messages";
import { drawSelection } from "./overlay";
import { MAX_TRANSACTIONS, type Transaction } from "./edits";
import { DEFAULT_PANELS, DEFAULT_PREFS, loadPanels, loadPrefs, savePanels, savePrefs } from "./preferences";
import { exists, KIND_NAMES } from "./scene";

// Positions by hand from via_reference_v8.kicad_pcb: see the note in studio-core.test.ts.
const design = fixture as unknown as PCBDesign;
const studioBoard = (d = design) => openBoard(d);

let c: StudioController;
const names = () => c.state.selection.map((i) => `${KIND_NAMES[c.scene.kind[i]!]}:${c.scene.labels[i]}`);
const find = (name: string) => {
  for (let i = 0; i < c.scene.count; i++) if (`${KIND_NAMES[c.scene.kind[i]!]}:${c.scene.labels[i]}` === name) return i;
  throw new Error(name);
};
/** A pointer event at a board position. */
const at = (x: number, y: number, more: Partial<PointerInput> = {}): PointerInput => {
  const [sx, sy] = worldToScreen(c.viewport!, x, y);
  return { id: 1, x: sx, y: sy, button: 0, additive: false, touch: false, ...more };
};
const click = (x: number, y: number, more?: Partial<PointerInput>) => {
  c.pointerDown(at(x, y, more));
  c.pointerUp(at(x, y, more));
};
const drag = (a: [number, number], b: [number, number], more?: Partial<PointerInput>) => {
  const end = at(...b, more);
  c.pointerDown(at(...a, more));
  c.pointerMove(end);
  c.pointerUp(end);
};

beforeEach(() => {
  localStorage.clear();
  c = new StudioController(studioBoard(), { ...DEFAULT_PREFS });
  c.resize(1000, 600, 1);
});

describe("selecting", () => {
  it("selects what is under the pointer, and the next thing on each further click", () => {
    click(110, 110); // between R1's pads
    expect(names()).toEqual(["component:R1"]);
    click(110.825, 110); // pad 2, the end of a SIG track, and R1 itself
    expect(names()).toEqual(["pad:R1.2"]);
    click(110.825, 110);
    expect(names()).toEqual(["track:SIG"]);
    click(110.825, 110);
    expect(names()).toEqual(["component:R1"]);
    click(110.825, 110);
    expect(names()).toEqual(["pad:R1.2"]);
    click(130, 122); // empty board
    expect(names()).toEqual([]);
  });

  it("adds and removes with Shift or Ctrl, and keeps the selection when nothing is there", () => {
    click(110, 110);
    click(118, 110, { additive: true });
    expect(names()).toEqual(["component:R1", "via:SIG"]);
    click(130, 122, { additive: true });
    expect(names()).toHaveLength(2);
    click(110, 110, { additive: true });
    expect(names()).toEqual(["via:SIG"]);
  });

  it("box-selects what is inside when dragged right, and what it touches when dragged left", () => {
    drag([107, 107], [113, 113]);
    expect(names()).toEqual(["component:R1"]);
    drag([113, 113], [107, 107]);
    // The VCC track up to y = 105 and the SIG track to x = 118 only cross the box.
    expect(names()).toEqual(["component:R1", "track:VCC", "track:SIG"]);
  });

  it("only selects what is drawn and allowed by the filter", () => {
    c.setFilter("pad", false);
    click(110.825, 110);
    expect(names()).toEqual(["track:SIG"]);
    c.applyPreset("front");
    click(120, 115); // C1 is on the back
    expect(names()).toEqual([]);
    c.reveal([find("component:C1")]);
    expect(names()).toEqual(["component:C1"]);
    expect(c.state.visibleLayers.has("B.Cu")).toBe(true);
  });

  it("shows a hidden kind when one is picked from a list, without moving the view if told to stay", () => {
    c.setShow("pads", false);
    const before = c.viewport;
    c.reveal([find("pad:R1.2")], true);
    expect(names()).toEqual(["pad:R1.2"]);
    expect(c.state.show).toEqual({ tracks: true, pads: true, vias: true, zones: true });
    expect(c.viewport).toEqual(before);
  });

  it("drops what is hidden from the selection and the net highlight", () => {
    c.selectNet(c.scene.nets.findIndex((n) => n.name === "SIG"));
    c.toggleLayer("B.Cu");
    c.toggleLayer("B.SilkS");
    // R1's pad, the F.Cu track and the via (on both sides) stay; C1's pad and the three B.Cu tracks go.
    expect(names()).toEqual(["pad:R1.2", "via:SIG", "track:SIG"]);
    c.setShow("vias", false);
    expect(names()).toEqual(["pad:R1.2", "track:SIG"]);
  });

  it("doesn't also click when the object menu takes over the pointer", () => {
    click(110, 110);
    // Ctrl+click on a Mac: the button goes down, the menu opens, the button comes up.
    c.pointerDown(at(110, 110, { additive: true }));
    c.pointerCancel();
    c.pointerUp(at(110, 110, { additive: true }));
    expect(names()).toEqual(["component:R1"]);
  });

  it("prefers the active layer where layers overlap", () => {
    // At (118, 110) SIG changes sides: an F.Cu track ends and a B.Cu track starts, under the via.
    c.setShow("vias", false);
    c.setActiveLayer("B.Cu");
    click(118, 110);
    expect(c.scene.layerSets[c.scene.layers[c.state.selection[0]!]!]).toEqual(["B.Cu"]);
    c.setActiveLayer("F.Cu");
    click(118, 110);
    expect(c.scene.layerSets[c.scene.layers[c.state.selection[0]!]!]).toEqual(["F.Cu"]);
  });

  it("selects a net, everything, and nothing", () => {
    const sig = c.scene.nets.findIndex((n) => n.name === "SIG");
    c.selectNet(sig);
    expect(c.state.selection).toHaveLength(7); // 2 pads, 4 tracks, 1 via
    c.selectAll();
    expect(names().filter((n) => n.startsWith("pad:"))).toEqual([]); // part of their components
    expect(names().filter((n) => n.startsWith("component:"))).toHaveLength(4);
    c.highlightNet(sig);
    c.escape();
    expect([c.state.selection.length, c.state.net]).toEqual([0, sig]);
    c.escape();
    expect(c.state.net).toBeNull();
  });
});

describe("moving around", () => {
  it("pans with the pan tool, the middle button or Space, without changing the selection", () => {
    click(110, 110);
    const pans: [() => void, Partial<PointerInput>][] = [
      [() => c.setTool("pan"), {}],
      [() => c.setTool("select"), { button: 1 }],
      [() => c.holdSpace(true), {}],
    ];
    for (const [prepare, more] of pans) {
      prepare();
      const { tx, ty, scale } = c.viewport!;
      c.pointerDown({ id: 1, x: 300, y: 300, button: 0, additive: false, touch: false, ...more });
      c.pointerMove({ id: 1, x: 340, y: 280, button: 0, additive: false, touch: false });
      c.pointerUp({ id: 1, x: 340, y: 280, button: 0, additive: false, touch: false, ...more });
      expect(c.viewport).toEqual({ scale, tx: tx + 40, ty: ty - 20 });
      expect(names()).toEqual(["component:R1"]);
    }
  });

  it("pinches to zoom around the fingers and then pans with the one that stays", () => {
    const touch = (id: number, x: number, y: number): PointerInput => ({ id, x, y, button: 0, additive: false, touch: true });
    const before = c.viewport!.scale;
    c.pointerDown(touch(1, 400, 300));
    c.pointerDown(touch(2, 500, 300));
    c.pointerMove(touch(2, 600, 300));
    expect(c.viewport!.scale).toBeCloseTo(before * 2, 6);
    c.pointerUp(touch(2, 600, 300));
    const { tx } = c.viewport!;
    c.pointerMove(touch(1, 390, 300));
    expect(c.viewport!.tx).toBeCloseTo(tx - 10, 6);
    c.pointerUp(touch(1, 390, 300));
    expect(c.state.selection).toHaveLength(0);
  });

  it("keeps the board fitted when the window changes, until the view is moved", () => {
    c.resize(500, 300, 1);
    const fitted = c.viewport!.scale;
    c.resize(1000, 600, 1);
    expect(c.viewport!.scale).toBeCloseTo(fitted * 2, 6);
    c.zoom(1);
    const moved = c.viewport;
    c.resize(700, 600, 1);
    expect(c.viewport).toEqual(moved);
  });

  it("keeps the board in its place on the screen when something appears beside or above the canvas", () => {
    /** Where the origin of the board is in the window. */
    const origin = (left: number, top: number) => [left + c.viewport!.tx, top + c.viewport!.ty, c.viewport!.scale];
    c.resize(1000, 600, 1, 270, 40);
    const fitted = origin(270, 40);
    c.setEditable(true);
    c.setTool("route"); // its options take 36 px
    c.resize(1000, 564, 1, 270, 76);
    expect(origin(270, 76)).toEqual(fitted);
    c.setTool("select");
    c.resize(1000, 600, 1, 270, 40);
    expect(origin(270, 40)).toEqual(fitted);
    c.zoom(1);
    const moved = origin(270, 40);
    c.resize(1270, 600, 1, 0, 40); // the browser panel is closed
    expect(origin(0, 40)).toEqual(moved);
  });

  it("can show parts parked outside the board outline", () => {
    const d = structuredClone(design);
    const [h1] = d.components.splice(3, 1);
    // The mounting hole (3.2 mm, at 145, 105) moved 1000 mm to the right: far beyond a fifth of the fitted zoom.
    d.components.push({ ...h1!, position: { x: 1145, y: 105 }, graphics: [], pads: h1!.pads.map((p) => ({ ...p, position: { x: 1145, y: 105 } })) });
    c = new StudioController(studioBoard(d), { ...DEFAULT_PREFS });
    c.resize(1000, 600, 1);
    expect(worldToScreen(c.viewport!, 1145, 105)[0]).toBeGreaterThan(1000);
    c.fitAll();
    expect(worldToScreen(c.viewport!, 1146.6, 105)[0]).toBeCloseTo(940, 0); // the 6% margin
    c.fit();
    for (let i = 0; i < 40; i++) c.zoom(-1);
    expect(worldToScreen(c.viewport!, 1146.6, 105)[0]).toBeLessThan(1000);
  });

  it("reports the pointer without waking the panels", () => {
    const panels = vi.fn();
    const cursor = vi.fn();
    c.subscribe(panels);
    c.subscribeView(cursor);
    c.pointerMove(at(110.13, 110.02));
    expect(cursor).toHaveBeenCalledTimes(1);
    expect(panels).not.toHaveBeenCalled();
    expect(c.scene.labels[c.cursor!.hover!]).toBe("R1");
    expect(c.snapped(c.cursor!.x, c.cursor!.y)).toEqual([110, 110]);
    c.setPrefs({ snapToGrid: false });
    expect(c.snapped(110.13, 110.02)).toEqual([110.13, 110.02]);
    c.pointerLeave();
    expect(c.cursor).toBeNull();
  });

  it("doesn't wake the panels while zooming and panning either", () => {
    const panels = vi.fn();
    const view = vi.fn();
    c.subscribe(panels);
    c.subscribeView(view);
    c.wheel(500, 300, -100, false);
    expect(c.zoomPct).toBe(116); // e^0.15
    c.pan(10, 0);
    expect(panels).not.toHaveBeenCalled();
    expect(view).toHaveBeenCalledTimes(2);
    c.fit();
    c.wheel(500, 300, -100_000, false);
    expect(c.zoomPct).toBe(165); // e^0.5, the most one event may do
  });

  it("repaints at once when resized, so the board doesn't blink", () => {
    const canvas = () => {
      const calls: string[] = [];
      const ctx = new Proxy({} as Record<string, unknown>, {
        get: (t, k: string) => (k in t ? t[k] : k === "canvas" ? { width: 10, height: 10 } : (...a: unknown[]) => (calls.push(k), k === "measureText" ? { width: a.length } : undefined)),
        set: (t, k: string, v) => ((t[k] = v), true),
      });
      return { calls, el: { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement };
    };
    const [base, picked, over] = [canvas(), canvas(), canvas()];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(7); // never runs
    const detach = c.attach(base.el, picked.el, over.el);
    c.resize(800, 500, 2);
    expect([base.el.width, base.el.height]).toEqual([1600, 1000]);
    expect(base.calls).toContain("stroke");
    detach();
    frame.mockRestore();
  });

  it("steps through grids and copper layers", () => {
    c.stepGrid(1);
    expect(c.state.grid).toBe(0.635);
    c.stepGrid(-1);
    expect(c.state.grid).toBe(0.5);
    c.cycleCopper();
    expect(c.state.activeLayer).toBe("B.Cu");
    c.cycleCopper();
    expect(c.state.activeLayer).toBe("F.Cu");
  });
});

describe("going on with another revision", () => {
  const next = (d = design) => {
    const n = new StudioController(studioBoard(d), { ...DEFAULT_PREFS }, undefined, c.view());
    n.resize(1000, 600, 1);
    return n;
  };

  it("keeps the view, the layers, the net and the selection", () => {
    c.applyPreset("back");
    c.setActiveLayer("B.Cu");
    c.setFilter("zone", false);
    c.highlightNet(c.scene.nets.findIndex((n) => n.name === "GND"));
    c.select([find("component:C1"), find("pad:J1.1")]);
    c.zoom(1);
    c.pan(13, -7);
    const d = structuredClone(design);
    d.components.shift(); // R1 is gone, so everything has another place in the scene
    const n = next(d);
    expect(n.viewport).toEqual(c.viewport);
    expect(n.state.selection.map((i) => n.scene.labels[i])).toEqual(["C1", "J1.1"]);
    expect([n.state.visibleLayers, n.state.activeLayer, n.state.filter.zone]).toEqual([c.state.visibleLayers, "B.Cu", false]);
    expect(n.scene.nets[n.state.net!]!.name).toBe("GND");
  });

  it("stays fitted when it was, and doesn't mind what is gone", () => {
    click(110, 110);
    const d = structuredClone(design);
    d.components.shift();
    const n = next(d);
    expect([n.state.selection, n.state.net]).toEqual([[], null]);
    n.resize(500, 300, 1);
    expect(n.zoomPct).toBe(100);
  });
});

describe("editing", () => {
  const part = (name: string) => {
    const { position: p, rotation, side } = c.live.part(find(`component:${name}`)).source;
    return [p.x, p.y, rotation, side];
  };
  const steps = () => c.editor.history.transactions.map((t) => t.label);
  const says = vi.fn();
  beforeEach(() => {
    says.mockReset();
    c.setEditable(true);
    c.editor.onNotice(says);
  });

  it("drags a selected part over the grid, with its tracks, and undoes it as one step", () => {
    click(110, 110);
    drag([110.1, 110.1], [112.4, 109.2]); // 2.3 right, 0.9 up: (112.3, 109.1), nearest 0.5 grid point (112.5, 109)
    expect(part("R1")).toEqual([112.5, 109, 0, "top"]);
    expect(names()).toEqual(["component:R1"]);
    const c1 = c.live.find("a1f0b6a4-0000-4000-8000-0000000000c1")!;
    expect([...c.scene.geom.subarray(c.scene.geomStart[c1], c.scene.geomStart[c1]! + 4)]).toEqual([111.675, 109, 109.175, 105]);
    expect(steps()).toEqual(["Move R1"]);
    c.editor.undo();
    expect(part("R1")).toEqual([110, 110, 0, "top"]);
    c.editor.redo();
    expect(part("R1")).toEqual([112.5, 109, 0, "top"]);
  });

  it("only drags what is selected; anywhere else a drag is a selection box", () => {
    drag([110, 110], [113, 113]);
    expect(part("R1")).toEqual([110, 110, 0, "top"]);
    click(110, 110);
    drag([110, 110], [114, 114], { additive: true });
    c.setEditable(false);
    drag([110, 110], [114, 114]);
    expect([part("R1"), steps()]).toEqual([[110, 110, 0, "top"], []]);
    // And says so with the mouse pointer.
    click(110, 110);
    c.pointerMove(at(110, 110));
    expect(c.overMovable).toBe(false);
    c.setEditable(true);
    c.pointerMove(at(110, 110));
    expect(c.overMovable).toBe(true);
    c.pointerMove(at(130, 122));
    expect(c.overMovable).toBe(false);
  });

  it("leaves the grid while Ctrl is held, or when snapping is off", () => {
    click(110, 110);
    drag([110, 110], [111.23, 110.07], { free: true });
    expect(part("R1").slice(0, 2)).toEqual([expect.closeTo(111.23, 6), expect.closeTo(110.07, 6)]);
    c.setPrefs({ snapToGrid: false });
    c.editor.undo();
    drag([110, 110], [111.23, 110.07]);
    expect(part("R1").slice(0, 2)).toEqual([expect.closeTo(111.23, 6), expect.closeTo(110.07, 6)]);
  });

  it("keeps the part under the pointer on the grid, and the rest of the group where it is relative to it", () => {
    c.editor.moveTo(find("component:R1"), { x: 110.2 });
    c.select([find("component:R1"), find("component:J1")]);
    drag([140, 116], [141.2, 116]);
    expect([part("R1")[0], part("J1")[0]]).toEqual([111.2, 141]);
  });

  it("picks parts up with a key, turns and flips them on the way, and puts them down with a click", () => {
    click(110, 110);
    c.pointerMove(at(110.4, 110.1));
    c.editor.pickUp();
    expect(c.state.carrying).toBe("Move R1");
    c.pointerMove(at(115.4, 112.1));
    c.editor.rotate(90);
    c.editor.flip();
    expect(steps()).toEqual([]); // nothing has happened yet
    click(115.4, 112.1);
    // Turned to 90 and then mirrored left to right: 180 - 90.
    expect([part("R1"), steps(), c.state.carrying]).toEqual([[115, 112, 90, "bottom"], ["Move R1"], null]);
    // The view shows the side it is on now.
    c.applyPreset("front");
    c.select([]);
    c.editor.goTo(0);
    click(110, 110);
    c.editor.flip();
    expect([names(), c.state.visibleLayers.has("B.Cu")]).toEqual([["component:R1"], true]);
  });

  it("puts everything back on Escape, on a right click and when the browser takes the pointer away", () => {
    for (const stop of [() => c.escape(), () => expect(c.opensMenu()).toBe(false), () => c.pointerCancel()]) {
      click(110, 110);
      c.editor.pickUp();
      c.pointerMove(at(120, 120));
      expect(c.live.isHidden(find("component:R1"))).toBe(true);
      stop();
      expect([part("R1"), c.state.carrying, c.live.isHidden(find("component:R1")), steps()]).toEqual([[110, 110, 0, "top"], null, false, []]);
      c.select([]);
    }
    expect(c.opensMenu()).toBe(true);
  });

  it("moves picked-up parts by as much as a finger moves, wherever it comes down", () => {
    const touch = (x: number, y: number) => at(x, y, { touch: true });
    click(110, 110, { touch: true });
    c.pointerLeave();
    c.editor.pickUp();
    c.pointerDown(touch(130, 120));
    c.pointerMove(touch(133.1, 120));
    expect(c.opensMenu()).toBe(false); // a long press doesn't get in the way
    c.pointerUp(touch(133.1, 120));
    expect(part("R1")).toEqual([113, 110, 0, "top"]);
    // Without picking up first, a finger pans.
    const { tx } = c.viewport!;
    c.pointerDown(touch(113, 110));
    c.pointerMove(touch(115, 110));
    c.pointerUp(touch(115, 110));
    expect([part("R1")[0], c.viewport!.tx > tx]).toEqual([113, true]);
  });

  it("refuses what is more than can be kept, and leaves what was done before as it was", () => {
    const target = { kind: "component", id: c.scene.ids[find("component:R1")]! } as const;
    const all = Array.from({ length: MAX_TRANSACTIONS }, (): Transaction => ({ label: "Unlock R1", changes: [{ kind: "edit_component", target, after: { locked: false } }] }));
    c.editor.load(all, all.length);
    click(110, 110);
    for (let k = 0; k < 3; k++) c.editor.nudge(1, 0); // the later ones have nothing to join
    expect(says).toHaveBeenCalledTimes(3);
    expect(says).toHaveBeenLastCalledWith("This is as much as VIA keeps unsaved. Save the board to go on.");
    expect([c.editor.history.transactions, part("R1")]).toEqual([all, [110, 110, 0, "top"]]);
  });

  it("nudges by grid steps, and quick ones are one step to undo", () => {
    vi.useFakeTimers();
    click(110, 110);
    expect(c.editor.nudge(1, 0)).toBe(true);
    vi.advanceTimersByTime(300);
    c.editor.nudge(1, 0);
    c.editor.nudge(0, -1);
    expect([part("R1"), steps()]).toEqual([[111, 109.5, 0, "top"], ["Move R1"]]);
    vi.advanceTimersByTime(3000);
    c.editor.nudge(1, 0);
    c.editor.rotate(90);
    c.editor.nudge(1, 0); // not part of what came before the turn
    expect([part("R1"), steps()]).toEqual([[112, 109.5, 90, "top"], ["Move R1", "Move R1", "Rotate R1", "Move R1"]]);
    c.editor.goTo(1);
    expect(part("R1")).toEqual([111, 109.5, 0, "top"]);
    c.editor.goTo(0);
    expect(part("R1")).toEqual([110, 110, 0, "top"]);
    c.select([]);
    expect(c.editor.nudge(1, 0)).toBe(false); // the arrow keys move the view then
    vi.useRealTimers();
  });

  it("moves what is being carried with the arrow keys too, and the pointer goes on from there", () => {
    click(110, 110);
    c.pointerMove(at(110, 110));
    c.editor.pickUp();
    expect(c.editor.nudge(2, 0)).toBe(true);
    expect([steps(), c.editor.carrying!.move.lead.x]).toEqual([[], 111]);
    c.pointerMove(at(110, 112));
    c.editor.drop();
    expect(part("R1")).toEqual([111, 112, 0, "top"]);
    // Without a pointer on the board, a new part comes to the middle of what can be seen: (125, 115) here.
    c.pointerLeave();
    c.editor.place("Resistor_SMD:R_0603_1608Metric");
    c.editor.nudge(1, 0);
    c.editor.nudge(0, -1);
    c.editor.drop();
    expect(part("R2")).toEqual([125.5, 114.5, 0, "top"]);
  });

  it("locks and unlocks everything selected in one step", () => {
    c.select([find("component:R1"), find("component:J1"), find("track:SIG")]);
    c.editor.lock(true);
    expect(["R1", "J1", "C1"].map((r) => c.scene.locked[find(`component:${r}`)])).toEqual([1, 1, 0]);
    c.editor.lock(true); // nothing left to lock
    c.editor.lock(false);
    expect(steps()).toEqual(["Lock 3 objects", "Unlock 3 objects"]);
    expect(c.scene.locked[find("component:R1")]).toBe(0);
  });

  it("refuses to move or delete locked parts, and says why", () => {
    const r1 = find("component:R1");
    c.editor.edit(r1, { locked: true }, "locked");
    c.select([r1]);
    c.editor.pickUp();
    c.editor.rotate(90);
    c.editor.remove();
    c.editor.nudge(1, 0);
    drag([110, 110], [115, 115]);
    expect([part("R1"), steps()]).toEqual([[110, 110, 0, "top"], ["Edit R1: locked"]]);
    expect(says).toHaveBeenCalledTimes(4);
    expect(says).toHaveBeenLastCalledWith("R1 is locked. Unlock it in its properties first.");
  });

  it("deletes parts, and brings them back as they were", () => {
    const r1 = find("component:R1");
    c.highlightNet(c.scene.nets.findIndex((n) => n.name === "SIG"));
    c.select([r1, find("pad:R1.2"), find("pad:C1.1")]);
    c.live.scene.locked[find("component:C1")] = 1;
    c.editor.remove();
    expect([names(), steps()]).toEqual([["pad:C1.1"], ["Delete R1"]]); // a locked one stays, and stays selected
    click(110, 110);
    expect(names()).toEqual([]);
    c.selectAll();
    expect(c.state.selection).not.toContain(r1);
    expect(c.live.components().map((p) => p.reference)).toEqual(["C1", "J1", "H1"]);
    c.editor.undo();
    click(110, 110);
    expect(c.state.selection).toEqual([r1]);
  });

  it("duplicates the selection and places another footprint, both held by the pointer", () => {
    click(110, 110);
    c.pointerMove(at(110, 110));
    c.editor.duplicate();
    c.pointerMove(at(110, 120));
    click(110, 120);
    expect([part("R2"), names(), steps()]).toEqual([[110, 120, 0, "top"], ["component:R2"], ["Add R2"]]);
    c.editor.place("Resistor_SMD:R_0603_1608Metric");
    c.pointerMove(at(125, 105));
    click(125, 105);
    expect([part("R3"), c.live.part(find("component:R3")).source.pads.map((p) => p.net)]).toEqual([[125, 105, 0, "top"], [null, null]]);
    c.editor.goTo(0);
    expect(c.live.components()).toHaveLength(4);
    expect(() => find("component:R3")).not.toThrow(); // it keeps its place, in case it comes back
    c.editor.goTo(2);
    expect([part("R2")[1], part("R3")[0]]).toEqual([120, 125]);
  });

  it("drops what was undone when something else is done", () => {
    click(110, 110);
    c.editor.nudge(1, 0);
    c.editor.rotate(90);
    c.editor.undo();
    c.editor.flip();
    expect([part("R1"), steps()]).toEqual([[110.5, 110, 180, "bottom"], ["Move R1", "Flip R1"]]);
    c.editor.redo();
    expect(steps()).toHaveLength(2);
  });

  it("connects pads that share a number together, and leaves pads without copper alone", () => {
    const d = structuredClone(design);
    const r1 = d.components[0]!;
    r1.pads.push({ ...r1.pads[0]!, position: { x: 110, y: 111 } }, { ...r1.pads[0]!, layers: ["F.Paste"] });
    c = new StudioController(studioBoard(d), { ...DEFAULT_PREFS });
    c.setEditable(true);
    c.editor.connect(find("component:R1") + 1, "GND");
    expect(c.live.part(find("component:R1")).source.pads.map((p) => p.net)).toEqual(["GND", "SIG", "GND", "VCC"]);
    expect(steps()).toEqual(["Edit R1: net of pad 1"]);
    c.editor.connect(find("component:R1") + 1, "GND");
    expect(steps()).toHaveLength(1);
  });

  it("connects a pad without a number alone: two of those aren't one pin", () => {
    const d = structuredClone(design);
    d.components[0]!.pads.forEach((p) => Object.assign(p, { number: "", net: null }));
    c = new StudioController(studioBoard(d), { ...DEFAULT_PREFS });
    c.setEditable(true);
    c.editor.connect(find("component:R1") + 2, "GND");
    expect(c.live.part(find("component:R1")).source.pads.map((p) => p.net)).toEqual([null, "GND"]);
    expect(steps()).toEqual(["Edit R1: net of pad without a number"]);
  });

  describe("tracks and vias", () => {
    const copper = (n: string) => c.live.find(`a1f0b6a4-0000-4000-8000-0000000000${n}`)!;
    /** Where a track runs, or a via is. */
    const run = (n: string) => {
      const i = copper(n);
      if (KIND_NAMES[c.scene.kind[i]!] === "via") return [c.live.via(i).x, c.live.via(i).y];
      const { start, end } = c.live.track(i);
      return [start.x, start.y, end.x, end.y];
    };

    it("moves a via with the tracks that end in it", () => {
      c.select([copper("d1")]);
      drag([118, 110], [119.1, 111.2]);
      expect([run("d1"), run("c4"), run("c5"), steps()]).toEqual([[119, 111], [110.825, 110, 119, 111], [119, 111, 120, 112], ["Move a via"]]);
      expect(c.editor.connectivity.missing).toEqual([]);
      c.editor.undo();
      c.setPrefs({ follow: false });
      c.select([copper("d1")]);
      drag([118, 110], [119, 111]);
      expect([run("d1"), run("c4")]).toEqual([[119, 111], [110.825, 110, 118, 110]]);
      expect(c.editor.connectivity.missing.map((m) => [m.apart, m.length])).toEqual([[true, 0]]); // c4 and c5 end at one place, on different sides
    });

    it("slides a track between its neighbours, or moves it alone when nothing follows", () => {
      c.select([copper("c2")]);
      drag([125, 105], [125.3, 104.1]); // 0.9 up: nearest 0.5 grid line 104
      expect([run("c1"), run("c2"), run("c3"), steps()]).toEqual([[109.175, 110, 109.175, 104], [109.175, 104, 140, 104], [140, 104, 140, 115], ["Move a track"]]);
      c.editor.undo();
      c.setPrefs({ follow: false, snapToGrid: false });
      drag([125, 105], [126, 104]);
      expect([run("c1"), run("c2")].map((r) => r.map((v) => Math.round(v * 1000) / 1000))).toEqual([[109.175, 110, 109.175, 105], [110.175, 104, 141, 104]]);
    });

    it("moves an end of the selected track by its handle, with the via or the tracks that meet there", () => {
      c.select([copper("c5")]); // on the back, from the via
      drag([118.1, 110.1], [118.1, 108.1]);
      expect([run("d1"), run("c4"), run("c5"), steps()]).toEqual([[118, 108], [110.825, 110, 118, 108], [118, 108, 120, 112], ["Move a track's end"]]);
      expect(names()).toEqual(["track:SIG"]);
      c.select([copper("c2")]);
      drag([109.175, 105], [108.2, 104.1]);
      expect([run("c1"), run("c2")]).toEqual([[109.175, 110, 108, 104], [108, 104, 140, 105]]);
      c.setPrefs({ follow: false });
      drag([140, 105], [142, 105]);
      expect([run("c2"), run("c3")]).toEqual([[108, 104, 142, 105], [140, 105, 140, 115]]);
      // Dropped on its other end nothing is left of it.
      drag([142, 105], [108, 104]);
      expect([exists(c.scene, copper("c2")), names()]).toEqual([false, []]);
    });

    it("keeps a via connected that was placed halfway along a track, whatever is moved", () => {
      c.setTool("via");
      click(125, 105);
      c.setTool("select");
      const via = c.scene.count - 1;
      const connected = (end: number[]) => {
        expect([run("c2"), c.live.via(via)]).toEqual([end, expect.objectContaining({ x: 125, y: 105, net: "VCC" })]);
        expect(c.editor.connectivity.missing).toEqual([]);
        expect(steps()).toHaveLength(2);
        c.editor.undo();
      };
      c.select([copper("c2")]);
      drag([109.175, 105], [109, 103]); // its end, with c1 that meets it there
      connected([109, 103, 125, 105]);
      c.select([copper("c2")]);
      drag([112, 105], [112, 103]); // the track itself
      connected([109.175, 103, 140, 103]);
      c.select([copper("c2")]);
      c.editor.moveEnd(copper("c2"), "start", { y: 104 }); // typed
      connected([109.175, 104, 125, 105]);
    });

    it("moves several as they are, and what they hold follows", () => {
      c.select([copper("c1"), copper("c2")]);
      drag([125, 105], [126, 104]);
      expect([run("c1"), run("c2"), run("c3"), steps()]).toEqual([[110.175, 109, 110.175, 104], [110.175, 104, 141, 104], [141, 104, 140, 115], ["Move 2 tracks"]]);
      c.editor.undo();
      // With their part, nothing between them changes.
      c.select([find("component:R1"), copper("c1"), copper("c4")]);
      drag([110, 110], [111, 111]);
      expect([part("R1"), run("c1"), run("c4"), run("d1"), run("c2"), run("c5")]).toEqual([
        [111, 111, 0, "top"], [110.175, 111, 110.175, 106], [111.825, 111, 119, 111], [118, 110], [110.175, 106, 140, 105], [118, 110, 120, 112],
      ]);
    });

    it("nudges a track or via by grid steps", () => {
      c.select([copper("c2")]);
      c.editor.nudge(0, -1);
      c.editor.nudge(0, -1);
      expect([run("c1"), run("c2"), steps()]).toEqual([[109.175, 110, 109.175, 104], [109.175, 104, 140, 104], ["Move a track"]]);
      c.editor.nudge(1, 0); // along itself: nothing to do, and the view stays too
      expect(steps()).toHaveLength(1);
    });

    it("puts a track on the other side, where it is", () => {
      c.select([copper("c4")]);
      c.editor.flip();
      expect([run("c4"), c.live.track(copper("c4")).layer, steps()]).toEqual([[118, 110, 110.825, 110], "B.Cu", ["Flip a track"]]);
      c.select([copper("d1")]);
      c.editor.flip(); // it goes through the whole board, so nothing changes
      expect(steps()).toHaveLength(1);
    });

    it("doesn't flip a via that isn't on all layers, also not while it is being moved", () => {
      const d = structuredClone(design);
      d.layers.push({ ...d.layers[0]!, index: 1, name: "In1.Cu", side: "inner" });
      Object.assign(d.vias[0]!, { via_type: "blind", layers: ["F.Cu", "In1.Cu"] });
      c = new StudioController(studioBoard(d), { ...DEFAULT_PREFS });
      c.resize(1000, 600, 1);
      c.setEditable(true);
      c.editor.onNotice(says);
      c.select([copper("d1")]);
      c.editor.flip();
      c.editor.pickUp({ x: 118, y: 110 });
      c.editor.carryTo(119, 110);
      c.editor.flip();
      expect(says.mock.calls).toEqual([["Blind and buried vias can't be flipped."], ["Blind and buried vias can't be flipped."]]);
      c.editor.drop();
      expect(run("d1")).toEqual([119, 110]);
    });

    it("deletes them, shows what came apart, and brings them back", () => {
      c.select([copper("c4"), copper("d1")]);
      c.editor.remove();
      expect([steps(), names()]).toEqual([["Delete 2 objects"], []]);
      const { missing } = c.editor.connectivity;
      expect(missing.map((m) => [c.scene.nets[m.net]!.name, m.apart, m.length])).toEqual([["SIG", true, expect.closeTo(7.175, 9)]]); // R1.2 to where c5 began
      c.showMissing(missing[0]!);
      expect(names()).toEqual(expect.arrayContaining(["pad:R1.2", "track:SIG"]));
      c.editor.undo();
      expect([c.editor.connectivity.missing, exists(c.scene, copper("d1"))]).toEqual([[], true]);
    });

    it("says what can't be done, and why", () => {
      const refuses = (items: number[], act: () => void) => {
        says.mockReset();
        c.select(items);
        act();
        return says.mock.lastCall?.[0];
      };
      const [arc, track] = [copper("c6"), copper("c4")];
      expect(refuses([arc], () => c.editor.pickUp())).toBe("Curved tracks can't be moved yet. Their width, layer and net can be changed, and they can be deleted.");
      expect(refuses([track], () => c.editor.duplicate())).toBe("Tracks and vias can't be duplicated. Route new ones with X.");
      c.select([track]);
      c.editor.lock(true);
      expect(refuses([track], () => c.editor.remove())).toBe("This track is locked. Unlock it in its properties first.");
      drag([118, 110], [118, 112]); // its handles are gone
      expect([steps(), run("c4")]).toEqual([["Lock a track"], [110.825, 110, 118, 110]]);
      // An unlocked one that ends there leaves it behind.
      c.select([copper("d1")]);
      drag([118, 110], [118, 111]);
      expect([run("c4"), run("c5")]).toEqual([[110.825, 110, 118, 110], [118, 111, 120, 112]]);
    });
  });

  it("draws what is being carried on top, and leaves it out of the board", () => {
    const texts: Record<string, string[]> = { base: [], over: [] };
    const canvas = (on: string) => {
      const ctx = new Proxy({ canvas: { width: 10, height: 10 } } as Record<string, unknown>, {
        get: (t, k: string) => (k in t ? t[k] : (text: string) => (k === "fillText" && texts[on]!.push(text), { width: 1, actualBoundingBoxAscent: 1 })),
        set: (t, k: string, v) => ((t[k] = v), true),
      });
      return { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    };
    let paint: (() => void) | null = null;
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => ((paint = () => fn(0)), 1));
    const labels = () => {
      texts.base = [];
      texts.over = [];
      paint!();
      return [texts.base.filter((t) => t.startsWith("R")), texts.over];
    };
    const detach = c.attach(canvas("base"), canvas("picked"), canvas("over"));
    c.resize(1000, 600, 1);
    click(110, 110);
    c.redraw();
    expect(labels()).toEqual([["R1"], []]);
    c.editor.pickUp();
    expect(labels()).toEqual([[], ["R1"]]);
    c.editor.cancel();
    expect(labels()).toEqual([["R1"], []]);
    detach();
    frame.mockRestore();
  });
});

describe("moving the view", () => {
  // Firefox draws while it is told to, other browsers after that.
  it.each(["while it is told to", "afterwards"])("shows the last full frame, moved, once full ones have been too slow for a browser that draws %s", (when) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const drawn = new Set<string>();
    const ctx = new Proxy({ canvas: { width: 10, height: 10 } } as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k] : () => {
        if (when !== "afterwards" && !drawn.size) now += took;
        drawn.add(k);
        return { width: 1, actualBoundingBoxAscent: 1 };
      }),
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    const canvas = () => ({ width: 0, height: 0, getContext: () => ctx }) as unknown as HTMLCanvasElement;
    let [now, took] = [0, 16];
    const frames: (() => void)[] = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => frames.push(() => fn(0)));
    const shown = () => {
      drawn.clear();
      if (when === "afterwards") now += took;
      for (const f of frames.splice(0)) f();
      return drawn.has("drawImage") ? "copy" : "board";
    };
    const pan = () => (c.pan(5, 0), shown());
    const detach = c.attach(canvas(), canvas(), canvas());
    c.resize(1000, 600, 1);
    expect(Array.from({ length: 6 }, pan)).toEqual(Array(6).fill("board"));
    took = 60;
    const slow = Array.from({ length: 7 }, pan);
    expect([slow.slice(0, 3), slow.slice(4)]).toEqual([Array(3).fill("board"), Array(3).fill("copy")]);
    vi.advanceTimersByTime(140);
    expect([shown(), pan()]).toEqual(["board", "copy"]); // exact again at rest, and it knows for the next time
    detach();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
});

describe("drawing options", () => {
  it("draws the active layer last and dims the others, but never the outline", () => {
    const strokes: { color: string; alpha: number }[] = [];
    const ctx = new Proxy({ strokeStyle: "", globalAlpha: 1 } as Record<string, unknown>, {
      get: (t, k: string) => (k === "stroke" ? () => strokes.push({ color: String(t.strokeStyle), alpha: Number(t.globalAlpha) }) : k in t ? t[k] : k === "canvas" ? { width: 10, height: 10 } : () => undefined),
      set: (t, k: string, v) => ((t[k] = v), true),
    }) as unknown as CanvasRenderingContext2D;
    const { model } = c.board;
    drawBoard(ctx, model, {
      viewport: c.viewport!, width: 10, height: 10, dpr: 1, theme: "dark", visibleLayers: new Set(["F.Cu", "B.Cu", "Edge.Cuts"]),
      show: { tracks: true, pads: false, vias: false, zones: false }, selected: null, activeLayer: "B.Cu", dim: 0.25,
    });
    const alphas = strokes.map((s) => Number(s.alpha.toFixed(4)));
    expect(alphas.at(-1)).toBe(0.85); // B.Cu, on top
    expect(alphas).toContain(0.2125); // F.Cu, 0.85 dimmed to a quarter
    expect(alphas).toContain(0.9); // Edge.Cuts, undimmed
  });

  it("fills the pours of a highlighted net, and rings the places where the outline is open", () => {
    const calls: string[] = [];
    const canvas = () => {
      const ctx = new Proxy({ canvas: { width: 10, height: 10 } } as Record<string, unknown>, {
        get: (t, k: string) => (k in t ? t[k] : (...a: number[]) => (k === "arc" && calls.push(`ring at ${a[0]}, ${a[1]}`), k === "fill" && calls.push(`fill ${String(t.fillStyle)} ${String(t.globalAlpha)}`), { width: 1, actualBoundingBoxAscent: 1 })),
        set: (t, k: string, v) => ((t[k] = v), true),
      });
      return { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    };
    let paint: (() => void) | null = null;
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => ((paint = () => fn(0)), 1));
    const detach = c.attach(canvas(), canvas(), canvas());
    c.resize(1000, 600, 1);
    const drawn = () => {
      calls.length = 0;
      paint!();
      return calls.filter((k) => k.startsWith("ring") || k === "fill #ffd84a 0.35").sort();
    };
    expect(drawn()).toEqual([]);
    c.highlightNet(c.scene.nets.findIndex((n) => n.name === "GND"));
    expect(drawn()).toEqual(["fill #ffd84a 0.35"]);
    c.highlightNet(null);
    c.setEditable(true);
    click(125, 100);
    c.editor.remove();
    expect(drawn()).toEqual(["ring at 100, 100", "ring at 150, 100"]);
    c.toggleLayer("Edge.Cuts");
    expect(drawn()).toEqual([]);
    detach();
    frame.mockRestore();
  });

  it("outlines a selected part's pads, or tints them when they are only a few pixels wide", () => {
    const last = (scale: number) => {
      const calls: string[] = [];
      const ctx = new Proxy({ globalAlpha: 1, canvas: { width: 10, height: 10 } } as Record<string, unknown>, {
        get: (t, k: string) => (k in t ? t[k] : () => (k === "fill" || k === "stroke" ? calls.push(`${k} ${String(t.globalAlpha)}`) : undefined)),
        set: (t, k: string, v) => ((t[k] = v), true),
      }) as unknown as CanvasRenderingContext2D;
      drawSelection(ctx, c.scene, [find("component:R1")], [find("pad:R1.1"), find("pad:R1.2")], { viewport: { scale, tx: 0, ty: 0 }, dpr: 1, theme: "dark" });
      return calls.at(-1);
    };
    // R1's pads are 0.8 mm wide: 8 px at 10 px/mm, 4 px at 5 px/mm.
    expect(last(10)).toBe("stroke 1");
    expect(last(5)).toBe("fill 0.4");
  });
});

describe("board messages", () => {
  const messages = (d?: PCBDesign) => boardMessages(d ? new StudioController(studioBoard(d), { ...DEFAULT_PREFS }) : c);
  const about = (d?: PCBDesign) => messages(d).map((m) => m.about);

  it("reports parser warnings and what is not exact, and nothing that doesn't apply", () => {
    expect(about()).toEqual(["Zones", "Text", "Rules"]);
    const d = structuredClone(design);
    d.warnings = [{ code: "unknown_token", message: "Skipped one" }];
    d.outline.graphics.pop();
    d.zones = [];
    d.vias[0]!.id = null;
    d.components[0]!.pads[0]!.shape = "custom";
    d.constraints.rules_source = "project_file";
    const m = messages(d);
    expect(m.map((x) => x.about)).toEqual(["Unknown token", "Outline", "Identity", "Pads", "Text"]);
    expect(m[3]!.text).toMatch(/^1 custom.* is drawn/);
  });

  it("doesn't ask for the project of a KiCad 5 board, which carries its own net classes", () => {
    const d = structuredClone(design);
    d.source.format_version = "20171130";
    expect(about(d)).toEqual(["Zones", "Text"]);
    d.source.format_version = null;
    expect(about(d)).toEqual(["Zones", "Text", "Rules"]);
  });

  it("follows the edits: an outline that opens, copper that is out of date, zones without any", () => {
    const said = () => messages().filter((m) => m.about === "Zones" || m.about === "Outline").map((m) => `${m.tone}: ${m.text.split(".")[0]}`);
    expect(said()).toEqual(["info: The zones show the copper that KiCad gave them in the file"]);
    c.setEditable(true);
    click(115, 110); // the SIG track on the front, which the GND zone on the back has nothing to do with
    c.editor.remove();
    expect(said()).toEqual(["warning: The copper of the zones is from before your last edits"]);
    c.editor.undo();
    const zone = c.scene.kind.findIndex((k) => KIND_NAMES[k] === "zone");
    c.editor.editOwn([zone], { layers: ["F.Cu"] }, "layers"); // KiCad 8: one zone, so nothing is out of date
    expect(said()).toEqual(["warning: One zone has no copper yet"]);
    c.editor.undo();
    click(125, 100); // the outline's upper edge
    c.editor.remove(); // KiCad fills a zone up to the edge of the board
    expect(said()).toEqual(["warning: The board outline isn't closed, so its area and edge distances can't be relied on", "warning: The copper of the zones is from before your last edits"]);
    c.select(Array.from(c.scene.kind, (k, i) => (KIND_NAMES[k] === "graphic" && exists(c.scene, i) && c.live.graphic(i).layer === "Edge.Cuts" ? i : -1)).filter((i) => i >= 0));
    c.editor.remove();
    expect(said()[0]).toBe("warning: The board has no outline");
  });
});

describe("preferences", () => {
  it("remembers valid settings and ignores broken ones", () => {
    savePrefs({ ...DEFAULT_PREFS, units: "mil", grid: 1.27 });
    expect(loadPrefs()).toEqual({ ...DEFAULT_PREFS, units: "mil", grid: 1.27 });
    localStorage.setItem("via-studio-prefs", '{"units":"furlong","grid":-4,"labels":"yes"}');
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    localStorage.setItem("via-studio-prefs", "{");
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
  });

  it("are saved when a setting changes, and not otherwise", () => {
    const save = vi.fn();
    c = new StudioController(studioBoard(), { ...DEFAULT_PREFS }, save);
    c.resize(1000, 600, 1);
    click(110, 110);
    c.zoom(1);
    expect(save).not.toHaveBeenCalled();
    c.setPrefs({ units: "mil" });
    expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PREFS, units: "mil" });
  });

  it("keeps panel sizes within limits and starts closed on small screens", () => {
    savePanels({ ...DEFAULT_PANELS, right: false, leftSize: 9999, rightSize: 300, bottomSize: 10, aside: "learn", results: "history" });
    expect(loadPanels(false)).toEqual({ left: true, right: false, bottom: true, leftSize: 480, rightSize: 300, bottomSize: 96, browse: "parts", aside: "learn", results: "history" });
    localStorage.setItem("via-studio-panels", '{"browse":"gossip"}');
    expect(loadPanels(false)).toEqual(DEFAULT_PANELS);
    expect(loadPanels(true)).toMatchObject({ left: false, right: false, bottom: false });
  });
});
