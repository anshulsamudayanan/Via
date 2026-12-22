import type { PCBDesign } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioBoard } from "@/lib/pcb/board-loader";
import { buildRenderModel } from "@/lib/pcb/render-model";
import { drawBoard } from "@/lib/pcb/renderer";
import { worldToScreen } from "@/lib/pcb/viewport";
import fixture from "@/test/fixtures/reference-board.json";

import { boardInfo, sourceObject } from "./board-info";
import { type PointerInput, StudioController } from "./controller";
import { boardMessages } from "./messages";
import { drawSelection } from "./overlay";
import { DEFAULT_PREFS, loadPanels, loadPrefs, savePanels, savePrefs } from "./preferences";
import { buildScene, KIND_NAMES } from "./scene";

// Positions by hand from via_reference_v8.kicad_pcb: see the note in studio-core.test.ts.
const design = fixture as unknown as PCBDesign;
function studioBoard(d: PCBDesign = design): StudioBoard {
  const model = buildRenderModel(d);
  return {
    model, stats: d.stats, scene: buildScene(d, model), info: boardInfo(d), dispose: () => undefined,
    nets: async () => ({ polylines: [], circles: [] }) as never,
    object: async (kind, i) => sourceObject(d, kind, i),
  };
}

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
  it("reports parser warnings and what is not exact, and nothing that doesn't apply", () => {
    expect(boardMessages(studioBoard()).map((m) => m.about)).toEqual(["Zones", "Text", "Rules"]);
    const d = structuredClone(design);
    d.warnings = [{ code: "unknown_token", message: "Skipped one" }];
    d.outline.closed = false;
    d.zones = [];
    d.vias[0]!.id = null;
    d.components[0]!.pads[0]!.shape = "custom";
    d.constraints.rules_source = "project_file";
    const m = boardMessages(studioBoard(d));
    expect(m.map((x) => x.about)).toEqual(["unknown_token", "Outline", "Identity", "Pads", "Text"]);
    expect(m[3]!.text).toMatch(/^1 custom.* is drawn/);
  });

  it("doesn't ask for the project of a KiCad 5 board, which carries its own net classes", () => {
    const d = structuredClone(design);
    d.source.format_version = "20171130";
    expect(boardMessages(studioBoard(d)).map((m) => m.about)).toEqual(["Zones", "Text"]);
    d.source.format_version = null;
    expect(boardMessages(studioBoard(d)).map((m) => m.about)).toEqual(["Zones", "Text", "Rules"]);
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
    savePanels({ left: true, right: false, bottom: true, leftSize: 9999, rightSize: 300, bottomSize: 10 });
    expect(loadPanels(false)).toEqual({ left: true, right: false, bottom: true, leftSize: 480, rightSize: 300, bottomSize: 96 });
    expect(loadPanels(true)).toMatchObject({ left: false, right: false, bottom: false });
  });
});
