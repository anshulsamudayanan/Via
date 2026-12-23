import type { PCBDesign } from "@via/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { StudioController } from "./controller";
import type { Edit } from "./edits";
import { DEFAULT_PREFS } from "./preferences";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb (see
 * editing.test.ts): R1 at (110, 110) with R1.1 VCC at (109.175, 110) and R1.2 SIG at (110.825, 110), where the tracks
 * c1 and c4 begin. J1.1 VCC is at (140, 115). c2, VCC, 0.25 mm wide, runs along y = 105, 5 mm from the board's edge.
 */
const design = fixture as unknown as PCBDesign;
const id = (n: string) => `a1f0b6a4-0000-4000-8000-0000000000${n}`;
const [R1, J1] = [id("01"), id("03")];

let c: StudioController;
const open = (change: (d: PCBDesign) => void = () => undefined) => {
  const d = structuredClone(design);
  change(d);
  c = new StudioController(openBoard(d), { ...DEFAULT_PREFS });
  c.setEditable(true);
};
beforeEach(() => open());

const edit = (kind: "component" | "track" | "via", of: string, after: object) => ({ kind: `edit_${kind}`, target: { kind, id: of }, after }) as Edit;
const move = (of: string, x: number, y: number) => edit("component", of, { x, y });
const position = (of: string) => c.live.part(c.live.find(of)!).source.position;
const track = (n: string) => c.live.track(c.live.find(id(n))!);
/** Everything there is to see of the board. */
const board = () => {
  const { bounds, geom, net, layers, locked, count, layerSets } = c.scene;
  const lines = Array.from({ length: count }, (_, i) => [bounds.slice(4 * i, 4 * i + 4), net[i], layerSets[layers[i]!], locked[i]].join());
  return { lines, geom: [...geom], layers: c.live.model.layers.map((l) => l.name), missing: c.editor.connectivity.missing.length, outline: c.live.outline.bounds };
};

describe("a proposal on the board", () => {
  it("is shown without being an edit, and locks the board until it is left", () => {
    const { editor } = c;
    const was = board();
    editor.propose("Optimize: placement", [move(R1, 112, 109)]);
    expect([position(R1), track("c1").start, track("c4").start]).toEqual([{ x: 112, y: 109 }, { x: 111.175, y: 109 }, { x: 112.825, y: 109 }]);
    expect([editor.history.transactions, c.state.preview, c.state.editable, editor.preview!.moves]).toEqual([[], "proposed", false, [{ from: expect.objectContaining({ x: 110, y: 110 }), to: { x: 112, y: 109 } }]]);
    expect(c.state.selection.map((i) => c.scene.ids[i]).sort()).toEqual([R1, id("c1"), id("c4")]);
    // Nothing else can be done meanwhile.
    editor.rotate(90);
    editor.remove();
    editor.nudge(1, 0);
    c.setTool("route");
    editor.moveTo(c.live.find(J1)!, { x: 100 });
    expect([editor.history.transactions, position(R1), c.state.tool]).toEqual([[], { x: 112, y: 109 }, "select"]);

    editor.compare(false);
    expect([c.state.preview, c.state.editable, position(R1), board()]).toEqual(["now", false, { x: 110, y: 110 }, was]);
    editor.compare(true);
    expect([c.state.preview, position(R1)]).toEqual(["proposed", { x: 112, y: 109 }]);
    c.escape(); // before it lets go of the selection
    expect([c.state.preview, c.state.editable, board(), c.state.selection.length]).toEqual([null, true, was, 3]);
  });

  it("is one step in the history once it is agreed to", () => {
    const { editor } = c;
    const was = board();
    editor.moveTo(c.live.find(J1)!, { x: 141 });
    const before = board();
    editor.propose("Optimize: placement", [move(R1, 112, 109), edit("via", id("d1"), { diameter: 1.2 })]);
    const { edits } = editor.preview!;
    const proposed = board();
    expect(editor.accept()).toBe(true);
    expect([board(), editor.preview, c.state.editable]).toEqual([proposed, null, true]);
    expect(editor.history.transactions.map((t) => t.label)).toEqual(["Move J1", "Optimize: placement"]);
    expect(editor.history.transactions[1]!.changes).toEqual(edits);
    editor.undo();
    expect(board()).toEqual(before);
    editor.undo();
    expect(board()).toEqual(was);
    expect(editor.accept()).toBe(false); // there is nothing to agree to
  });

  it("takes a track along that leads from one moved part to another", () => {
    // One track from R1.1 straight to J1.1 instead of three.
    open((d) => {
      const [first] = d.tracks.filter((t) => t.id === id("c1"));
      d.tracks = [...d.tracks.filter((t) => ![id("c1"), id("c2"), id("c3")].includes(t.id!)), { ...first!, start: { x: 109.175, y: 110 }, end: { x: 140, y: 115 } }];
    });
    const { editor } = c;
    const { missing } = editor.connectivity;
    editor.propose("Placement", [move(R1, 112, 109), move(J1, 141, 116)]);
    expect([track("c1").start, track("c1").end]).toEqual([{ x: 111.175, y: 109 }, { x: 141, y: 116 }]);
    expect(editor.preview!.edits.filter((e) => e.target.id === id("c1"))).toHaveLength(1);
    expect(editor.preview!.after.missing).toBe(missing.length);
    editor.leave();
    c.setPrefs({ follow: false });
    editor.propose("Placement", [move(R1, 112, 109), move(J1, 141, 116)]);
    expect(editor.preview!.edits.map((e) => e.target.id)).toEqual([R1, J1]);
    expect(editor.preview!.after.missing - missing.length).toBe(3); // R1.1, R1.2 and J1.1 lose their tracks; J1.2 its own one, but it wasn't connected to the rest
  });

  it("is measured against the board as it is", () => {
    const { editor } = c;
    editor.propose("Wider", [edit("track", id("c2"), { width: 1 })]);
    const { before, after } = editor.preview!;
    expect([before, after]).toEqual([{ missing: 0, shorts: 2, close: 2 }, before]); // the arc c6 and c7 touch C1.2
    // Half of it reaches 4.52 mm: to 0.48 mm from the edge, which needs 0.5 mm, and to 0.08 mm from the via (118, 110) of 0.8 mm.
    editor.propose("Wider", [edit("track", id("c2"), { width: 9.04 })]);
    expect(editor.preview!.after).toEqual({ ...before, close: 4 });
    // 4.55 mm: past the upper end of R1.2 at y = 109.525.
    editor.propose("Wider", [edit("track", id("c2"), { width: 9.1 })]);
    expect(editor.preview!.after).toEqual({ ...before, close: 4, shorts: 3 });
    expect(editor.preview!.before).toEqual(before); // not against the proposal before it
  });

  it("leaves the outline and the layers as they were", () => {
    const { editor } = c;
    const was = board();
    const outline = c.scene.ids.filter((_, i) => c.live.ownAt(i)?.kind === "graphic" && c.live.graphic(i).layer === "Edge.Cuts");
    editor.propose("Smaller", [
      ...outline.map((of) => ({ kind: "edit_graphic", target: { kind: "graphic", id: of }, after: { points: c.live.graphic(c.live.find(of)!).points.map(([x, y]) => [Math.min(x, 145), y] as const) } }) as Edit),
      { kind: "set_copper_layer_count", target: { kind: "stackup", id: "stackup" }, after: { count: 4 } },
    ]);
    expect([c.live.outline.bounds!.maxX, c.live.stack]).toEqual([145, ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]]);
    expect(editor.preview!.area!.maxX).toBeGreaterThanOrEqual(150); // where it was and where it would be
    editor.leave();
    expect([board(), c.live.stack]).toEqual([was, ["F.Cu", "B.Cu"]]);
  });

  it("ends when other edits come, or when the board can't be edited any more", () => {
    const { editor } = c;
    const notify = vi.fn();
    editor.onNotice(notify);
    editor.propose("Placement", [move(R1, 112, 109)]);
    editor.load([{ label: "From another tab", changes: [move(J1, 141, 115)] }], 1);
    expect([c.state.preview, c.state.editable, position(R1), position(J1)]).toEqual([null, true, { x: 110, y: 110 }, { x: 141, y: 115 }]);
    editor.propose("Placement", [move(R1, 112, 109)]);
    c.setEditable(false);
    expect([c.state.preview, c.state.editable, position(R1)]).toEqual([null, false, { x: 110, y: 110 }]);
    editor.propose("Placement", [move(R1, 112, 109)]);
    expect([c.state.preview, notify.mock.calls]).toEqual([null, []]);
  });
});
