import { ApiError } from "@via/api-client";
import type { PCBDesign, Revision } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VIEWER_COLORS } from "@/lib/pcb/palette";
import { worldToScreen } from "@/lib/pcb/viewport";
import fixture from "@/test/fixtures/reference-board.json";
import { mockClient, revision } from "@/test/helpers";
import { openBoard } from "@/test/studio-board";

import { Comparison } from "./comparison";
import { StudioController } from "./controller";
import type { Edit } from "./edits";
import { DEFAULT_PREFS } from "./preferences";
import { KIND, padsOf } from "./scene";

// Positions by hand from via_reference_v8.kicad_pcb: 50 × 30 mm from (100, 100), R1 at (110, 110), C1 at (120, 115) on the back.
const design = fixture as unknown as PCBDesign;
const id = (n: string) => `a1f0b6a4-0000-4000-8000-0000000000${n}`;
const changed = (change: (d: PCBDesign) => void) => {
  const d = structuredClone(design);
  change(d);
  return d;
};
/** Another revision: R1 is 22k, C1 is gone, and a track of VCC is wider. */
const other = changed((d) => {
  d.components[0]!.value = "22k";
  d.components.splice(1, 1);
  d.tracks[0]!.width = 0.5;
});
const moveR1 = (x: number): Edit => ({ kind: "edit_component", target: { kind: "component", id: id("01") }, after: { x, y: 110 } }) as Edit;

let c: StudioController;
let off: () => void = () => undefined;
const files: Record<string, PCBDesign | Promise<PCBDesign>> = {};
const revisions = { reimport: vi.fn(), get: vi.fn() };
const client = mockClient({ pcb: { normalized: vi.fn(async (_: string, r: string) => files[r]) }, revisions });
const rev = (n: number, over: Partial<Revision> = {}) => revision({ id: `r${n}`, revision_number: n, ...over });
/** Studio with a revision on the screen, ready to be compared. */
function start(here: number, wanted?: Revision, editor = true) {
  const comparison = new Comparison(client, "d1", rev(here), c, editor, wanted);
  off = comparison.start();
  return comparison;
}
const rows = (k: Comparison) => k.state.rows?.map((d) => `${d.how} ${d.kind} ${d.name}: ${d.note("mm")}`);
const on = (n: string) => c.live.find(id(n))!;
const at = (x: number, y: number) => c.at(...worldToScreen(c.viewport!, x, y)).map((i) => c.scene.labels[i]);

beforeEach(() => {
  localStorage.clear();
  c = new StudioController(openBoard(design), { ...DEFAULT_PREFS });
  c.resize(1000, 600, 1);
  c.setEditable(true);
  Object.assign(files, { r1: design, r2: design, r3: other });
});
afterEach(() => {
  off();
  vi.clearAllMocks();
});

describe("comparing the board with another revision", () => {
  it("shows what the unsaved edits have changed, until it is closed", async () => {
    c.editor.load([{ label: "Move R1", changes: [moveR1(112)] }], 1);
    c.select([on("02")]);
    const k = start(2);
    await k.open(rev(2));
    expect(k.names).toEqual({ older: "r2", newer: "r2 with your edits" });
    expect(rows(k)).toEqual(["changed part R1: Position: 110, 110 mm → 112, 110 mm"]);
    // Drawn as a difference, so it is left out of the board. Nothing can be edited meanwhile.
    expect([c.live.isHidden(on("01")), c.live.isHidden(on("02")), c.state.editable, c.state.selection]).toEqual([true, false, false, []]);
    expect(at(112, 110)).toEqual(["SIG", "R1"]); // but it can be looked at: a track of SIG ends there
    k.show("older");
    expect([c.live.isHidden(on("01")), at(112, 110)]).toEqual([false, []]);
    k.flip();
    expect([k.state.shown, at(112, 110)]).toEqual(["newer", ["SIG", "R1"]]);
    k.flip();
    expect(k.state.shown).toBe("older");
    c.reveal([on("02")]); // from a list: it is on this board
    expect([k.state.shown, c.state.selection]).toEqual(["both", [on("02")]]);
    c.escape();
    expect([k.state.with, c.beside, c.live.isHidden(on("01")), c.state.editable, c.state.selection]).toEqual([null, null, false, true, [on("02")]]);
  });

  it("goes from the older revision to the newer one, whichever is on the screen", async () => {
    const k = start(2);
    await k.open(rev(3));
    expect(k.names).toEqual({ older: "r2", newer: "r3" });
    expect(rows(k)).toEqual(["removed part C1: 100nF, Capacitor_SMD:C_0603_1608Metric, 120, 115 mm", "changed part R1: Value: 10k → 22k", "changed copper VCC: 1 track changed"]);
    expect([on("01"), on("02"), on("c1")].map(c.live.isHidden)).toEqual([true, true, true]);
    off();
    c = new StudioController(openBoard(other), { ...DEFAULT_PREFS });
    const back = start(3);
    await back.open(rev(2));
    expect(back.names).toEqual({ older: "r2", newer: "r3" });
    expect(rows(back)).toEqual(rows(k) ?? ["removed part C1: 100nF, Capacitor_SMD:C_0603_1608Metric, 120, 115 mm", "changed part R1: Value: 10k → 22k", "changed copper VCC: 1 track changed"]);
  });

  it("follows the board on the screen, and keeps what is open as long as it is different", async () => {
    c.editor.load([{ label: "Move R1", changes: [moveR1(112)] }, { label: "Move R1", changes: [moveR1(113)] }], 2);
    const k = start(2);
    await k.open(rev(2));
    k.pick(k.state.rows![0]!);
    c.editor.load(c.editor.history.transactions, 1); // taken over from another tab
    expect(k.state.open!.note("mm")).toBe("Position: 110, 110 mm → 112, 110 mm");
    c.editor.load(c.editor.history.transactions, 0);
    expect([k.state.rows, k.state.open, k.names.newer, c.live.isHidden(on("01"))]).toEqual([[], null, "r2", false]);
  });

  it("goes to what is picked, and switches on what can't be seen of it", async () => {
    files.r3 = changed((d) => {
      d.layers.push({ ...d.layers.find((l) => l.name === "B.Cu")!, name: "In1.Cu", side: "inner" });
      d.tracks.push({ ...d.tracks[0]!, id: "new", uuid: "new", layer: "In1.Cu" });
      d.components[1]!.value = "1uF";
    });
    const k = start(2);
    c.toggleLayer("B.SilkS");
    c.toggleLayer("B.Cu");
    await k.open(rev(3));
    expect(c.state.visibleLayers.has("In1.Cu")).toBe(true); // it isn't in this board's list of layers
    c.fit();
    const whole = c.viewport!;
    k.pick(k.state.rows!.find((d) => d.name === "C1")!);
    expect([c.drawn(on("02")), c.viewport!.scale > whole.scale]).toEqual([true, true]);
    const [x, y] = worldToScreen(c.viewport!, 120, 115);
    expect([Math.round(x), Math.round(y)]).toEqual([500, 300]);
    const near = c.viewport;
    k.pick(null);
    expect([c.viewport, k.state.open]).toEqual([near, null]);
  });

  it("says why a revision couldn't be loaded, and forgets one that comes too late", async () => {
    files.r1 = Promise.reject(new ApiError(503, "unavailable", "VIA can't be reached."));
    const k = start(2);
    await k.open(rev(1));
    expect([k.state.problem, k.state.loading, k.state.rows, c.state.editable]).toEqual(["VIA can't be reached.", false, null, true]);
    let answer: (d: PCBDesign) => void = () => undefined;
    files.r1 = new Promise((done) => (answer = done));
    const late = k.open(rev(1));
    expect([k.state.loading, k.state.problem]).toEqual([true, null]);
    await k.open(rev(3));
    answer(design);
    await late;
    expect([k.state.with!.id, k.state.rows!.length]).toEqual(["r3", 3]);
  });

  it("has a file read again that an older version of VIA has read, for people who can edit", async () => {
    const old = rev(1, { outdated: true });
    revisions.reimport.mockResolvedValue({ ...old, status: "ready" });
    const reader = start(2, undefined, false);
    files.r1 = changed((d) => void (d.schema_version = "1.1.0"));
    await reader.open(old);
    expect([revisions.reimport.mock.calls.length, reader.uneven]).toEqual([0, true]);
    off();
    files.r1 = design;
    const editor = start(2, old);
    await vi.waitFor(() => expect(editor.state.rows).toEqual([]));
    expect([revisions.reimport.mock.calls, editor.uneven]).toEqual([[["r1"]], false]);
  });

  it("makes room for a proposal", async () => {
    const k = start(2);
    await k.open(rev(3));
    c.editor.propose("Nothing", []);
    expect(k.state.with).not.toBeNull();
    c.editor.propose("Move R1", [moveR1(112)]);
    expect([k.state.with, c.state.preview]).toEqual([null, "proposed"]);
    await k.open(rev(3));
    expect([c.state.preview, c.live.part(on("01")).source.position.x]).toEqual([null, 110]);
  });
});

describe("drawing two boards", () => {
  /** What a canvas is asked to draw in the colours of the comparison: how strong, and with which line. */
  function watch() {
    const calls: string[] = [];
    const texts: string[] = [];
    const colors = Object.fromEntries((["older", "newer"] as const).map((k) => [VIEWER_COLORS.dark[k], k]));
    const canvas = (upper: boolean) => {
      let dash = "";
      const ctx = new Proxy({ canvas: { width: 10, height: 10 } } as Record<string, unknown>, {
        get: (t, k: string) => {
          if (k in t) return t[k];
          return (...a: unknown[]) => {
            const color = colors[String(k === "fill" ? t.fillStyle : t.strokeStyle)];
            if (k === "setLineDash") dash = (a[0] as number[]).length ? " dashed" : "";
            if (color && (k === "fill" || k === "stroke")) calls.push(`${color} ${k} ${String(t.globalAlpha)}${dash}`);
            if (k === "fillText") texts.push(`${upper ? "difference" : "board"} ${String(a[0])}`);
            return { width: 1, actualBoundingBoxAscent: 1 };
          };
        },
        set: (t, k: string, v) => ((t[k] = v), true),
      });
      return { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    };
    let paint: (() => void) | null = null;
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => ((paint = () => fn(0)), 1));
    const detach = c.attach(canvas(false), canvas(true), canvas(false));
    c.resize(1000, 600, 1);
    return {
      drawn: () => {
        calls.length = texts.length = 0;
        c.redraw();
        paint!();
        return { calls: [...new Set(calls)], texts: texts.filter((t) => /[RC]1$/.test(t)).sort() };
      },
      stop: () => {
        detach();
        frame.mockRestore();
      },
    };
  }

  it("tells the two apart by colour and by line, and lets the others step back when one is picked", async () => {
    const k = start(2);
    await k.open(rev(3));
    const { drawn, stop } = watch();
    const all = ["newer stroke 0.75", "newer fill 0.75", "newer stroke 1", "older stroke 0.3", "older fill 0.3", "older stroke 1 dashed"];
    // R1 is on both boards, C1 only on the older one.
    expect(drawn()).toEqual({ calls: all, texts: ["difference C1", "difference R1", "difference R1"] });
    k.pick(k.state.rows!.find((d) => d.name === "C1")!);
    const { calls } = drawn();
    expect(calls.filter((call) => call.startsWith("newer")).map((call) => Number(call.split(" ")[2]))).toEqual([0.1875, 0.1875, 0.25]); // a quarter
    expect(calls).toEqual(expect.arrayContaining(["older fill 0.3", "older fill 0.075"]));
    // One board by itself, with only what is picked in its colour.
    c.fit();
    k.show("older");
    expect(drawn()).toEqual({ calls: ["older fill 0.3", "older stroke 1 dashed"], texts: ["board C1", "board R1"] });
    k.show("newer");
    expect(drawn()).toEqual({ calls: [], texts: ["board R1"] });
    k.pick(k.state.rows!.find((d) => d.name === "R1")!);
    c.fit();
    expect(drawn()).toEqual({ calls: ["newer fill 0.75", "newer stroke 1"], texts: ["board R1"] });
    k.pick(null);
    expect(drawn().calls).toEqual([]);
    stop();
  });

  it("draws a part with its pads, and hides what is switched off", async () => {
    c.editor.load([{ label: "Move R1", changes: [moveR1(112)] }], 1);
    const k = start(2);
    await k.open(rev(2));
    const { drawn, stop } = watch();
    expect(padsOf(c.scene, on("01")).map((i) => [c.scene.kind[i], c.scene.labels[i]])).toEqual([[KIND.pad, "R1.1"], [KIND.pad, "R1.2"]]);
    expect(drawn().calls).toContain("newer fill 0.75");
    c.toggleLayer("F.Cu");
    c.toggleLayer("F.SilkS");
    expect(drawn().calls).toEqual([]);
    stop();
  });
});
