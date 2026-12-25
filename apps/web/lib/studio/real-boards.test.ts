import path from "node:path";

import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import { buildRenderModel } from "@/lib/pcb/render-model";
import { viewOnlyBoards, engine, parseProject, projectBoards, realBoards } from "@/test/engine";
import { openBoard } from "@/test/studio-board";

import { Carry } from "./carry";
import type { Motion } from "./motion";
import { placementOf } from "./component-state";
import { Connectivity, missingText } from "./connectivity";
import { StudioController } from "./controller";
import { type Edit, EditHistory } from "./edits";
import { objectsAt, objectsIn } from "./hit-test";
import { LiveBoard } from "./live-board";
import { DEFAULT_PREFS } from "./preferences";
import { buildScene, KIND, SHAPE } from "./scene";
import { SpatialIndex } from "./spatial-index";
import { TrackDrag } from "./track-drag";

/*
 * Real KiCad 5.1 to 9.0 boards, and EAGLE and IPC-2581 boards, parsed by VIA's own engine (test/engine.ts).
 * The engine counts objects and totals per net in Python; Studio builds its scene separately in TypeScript,
 * so the two have to agree. (tests/engineering checks the engine's counts against the raw files.)
 */
type WithTotals = PCBDesign & { net_stats: { name: string; pad_count: number; track_count: number; via_count: number; track_length: number }[] };

function parse(board: string): WithTotals {
  const result = engine<{ ok: boolean; design: WithTotals }>(["-m", "via_pcb.cli", "--filename", path.basename(board)], board);
  if (!result.ok) throw new Error(`${board} didn't parse`);
  return result.design;
}

describe.skipIf(!realBoards.length)("real boards", () => {
  it.each(realBoards.length ? [...realBoards, ...viewOnlyBoards].map((b) => [path.basename(b), b]) : [["(not fetched)", ""]])("%s: every object is in the scene, can be picked, and adds up", (_name, board) => {
    const design = parse(board);
    const model = buildRenderModel(design);
    const scene = buildScene(design, model);
    const index = new SpatialIndex(scene);
    const count = (k: keyof typeof KIND) => scene.kind.filter((v) => v === KIND[k]).length;
    const { stats } = design;
    expect([count("component"), count("pad"), count("track"), count("via"), count("zone")]).toEqual([
      stats.component_count, stats.pad_count, stats.track_count, stats.via_count, stats.zone_count,
    ]);
    expect(new Set(scene.ids).size).toBe(scene.count);

    const totals = new Map(scene.nets.map((n) => [n.name, n]));
    for (const s of design.net_stats) {
      if (!s.name) continue; // KiCad's "no net"
      const n = totals.get(s.name)!;
      expect([s.name, n.pads, n.tracks, n.vias]).toEqual([s.name, s.pad_count, s.track_count, s.via_count]);
      expect(Math.abs(n.length - s.track_length)).toBeLessThan(1e-3);
    }

    // Pointing at an object's own position, with no tolerance, always finds it.
    const missed: string[] = [];
    for (let i = 0; i < scene.count; i++) {
      const source = scene.source[i]!;
      const positions: Partial<Record<number, () => { x: number; y: number }>> = {
        [KIND.pad]: () => design.components[scene.source[scene.parent[i]!]!]!.pads[source]!.position,
        [KIND.via]: () => design.vias[source]!.position,
        [KIND.track]: () => design.tracks[source]!.mid ?? design.tracks[source]!.start,
        [KIND.zone]: () => design.zones[source]!.outline[0]!,
        [KIND.component]: () => ({ x: (scene.bounds[4 * i]! + scene.bounds[4 * i + 2]!) / 2, y: (scene.bounds[4 * i + 1]! + scene.bounds[4 * i + 3]!) / 2 }),
      };
      const at = positions[scene.kind[i]!]?.();
      if (at && !objectsAt(scene, index, at.x, at.y, 0.001, () => true).includes(i)) missed.push(`${scene.kind[i]}:${scene.labels[i]}`);
    }
    expect(missed).toEqual([]);

    // A box around everything holds everything; pads go with their component.
    const all = objectsIn(scene, index, index.extent!, true, () => true);
    expect(all).toHaveLength(scene.count - count("pad"));
  }, 60_000);

  // Older boards have tracks that run through pads and vias, and tracks that end halfway along others.
  it.each(projectBoards.filter((b) => b.includes("_9.0.")).map((b) => [path.basename(b), b]))("%s: nothing comes apart when parts, vias and tracks are moved", (_name, board) => {
    // Without its pours: what those connect is only known again once KiCad has filled them.
    const live = new LiveBoard(openBoard({ ...parseProject(board), zones: [] }));
    const { scene: s } = live;
    const history = new EditHistory();
    const connectivity = new Connectivity(live);
    connectivity.groups(0);
    const lost: string[] = [];
    let moved = 0;
    const move = (what: string, motion: Motion) => {
      live.update(history.set([{ label: "", changes: motion.edits() }], 1), history);
      for (const m of connectivity.missing) if (m.apart) lost.push(`${what}: ${missingText(s, m, connectivity.groups(m.net))}`);
      live.update(history.set([], 0), history);
      moved++;
    };
    const { count } = s;
    for (let i = 0; i < count; i++) {
      if (s.kind[i] === KIND.component) {
        const part = live.part(i).source;
        const carry = () => new Carry(live, { parts: [{ id: s.ids[i]!, at: i, part }] }, placementOf(part), true);
        const [shifted, turned] = [carry(), carry()];
        shifted.moveBy(1.3, 0.7);
        turned.rotate(90);
        move(`${part.reference} moved`, shifted);
        move(`${part.reference} turned`, turned);
      }
      if (i % 40) continue; // the others by sample: all of them take minutes
      if (s.kind[i] === KIND.via) {
        const via = new Carry(live, { copper: new Map([[i, "whole"]]) }, live.via(i), true);
        via.moveBy(0.6, -0.4);
        move(`via ${i}`, via);
      } else if (s.kind[i] === KIND.track && s.shape[i] === SHAPE.capsule) {
        const { start, end } = live.track(i);
        for (const mm of [0.4, -1.3]) {
          const length = Math.hypot(end.x - start.x, end.y - start.y) / mm;
          const slide = new TrackDrag(live, i);
          slide.moveBy((start.y - end.y) / length, (end.x - start.x) / length);
          move(`track ${i}`, slide);
        }
      }
    }
    expect(moved).toBeGreaterThan(140);
    expect(lost).toEqual([]);
  }, 120_000);

  it.each(projectBoards.filter((b) => b.includes("_9.0.")).map((b) => [path.basename(b), b]))("%s: many parts can be moved in a proposal, and are back when it is left", (_name, board) => {
    const c = new StudioController(openBoard({ ...parseProject(board), zones: [] }), { ...DEFAULT_PREFS });
    c.setEditable(true);
    const { editor, live, scene: s } = c;
    const lines = () => Array.from({ length: s.count }, (_, i) => [s.ids[i], s.net[i], s.layers[i], ...s.bounds.subarray(4 * i, 4 * i + 4), ...s.geom.subarray(s.geomStart[i], s.geomStart[i + 1])].join());
    const was = [lines(), editor.connectivity.missing.length] as const;
    const parts = s.ids.filter((_, i) => s.kind[i] === KIND.component);
    // Neighbours go different ways, so tracks between them are pulled at both ends.
    const edits = parts.map((id, k) => ({ kind: "edit_component", target: live.target(live.find(id)!), after: { x: live.part(live.find(id)!).source.position.x + (k % 3) - 1, rotation: k % 2 ? 90 : 0 } }) as Edit);
    editor.propose("All of them", edits);
    expect(editor.connectivity.missing.filter((m) => m.apart).map((m) => missingText(s, m, editor.connectivity.groups(m.net)))).toEqual([]);
    expect(editor.preview!.after.close).not.toBeNull();
    editor.leave();
    expect([lines().slice(0, was[0].length), editor.connectivity.missing.length]).toEqual(was);
  }, 60_000);
});
