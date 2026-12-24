import path from "node:path";

import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import type { LayerPrims, StrokeGroup } from "@/lib/pcb/render-model";
import { engine, ownBoards, realBoards } from "@/test/engine";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { movesCopper } from "./board-objects";
import { Carry, type Item } from "./carry";
import { compareBoards } from "./compare";
import { takesNet } from "./component-state";
import { Connectivity } from "./connectivity";
import { type Edit, EditHistory, mergeEdits } from "./edits";
import { LiveBoard } from "./live-board";
import { copies } from "./new-parts";
import { gripsOf, Reshape } from "./reshape";
import { exists, KIND, KIND_NAMES, type Scene } from "./scene";

/*
 * Every part of every board is moved, turned, flipped, renamed, rewired and copied twice: by the engine that writes
 * the file when a draft is saved, and by Studio, which shows the edit at once. So are tracks and vias from all over it,
 * and the board's zones, drawings, outline, texts and layers. What people see has to be what they get.
 */
type Objects = Pick<PCBDesign, "components" | "tracks" | "vias" | "zones" | "graphics" | "texts" | "outline" | "layers">;
interface Result {
  source: { format_version: string };
  nets: string[];
  before: Objects;
  takes_net: boolean[][];
  edits: Edit[];
  after: Objects;
  /** Whether each edit by itself may change the copper of zones. */
  moves_copper: boolean[];
}

/** Paths where two values differ. Numbers may differ by a rounding in the last of six decimals, and a net's length by that of each of its tracks. */
function differences(a: unknown, b: unknown, at = ""): string[] {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= (at.endsWith(".length") ? 1e-4 : 2e-6) ? [] : [`${at}: ${a} != ${b}`];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => differences((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`));
  }
  return a === b ? [] : [`${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
}

/** Compares what exists in two scenes, object by object. New ones are behind everything else in one that was edited, except for components. */
function sceneDifferences(a: Scene, b: Scene): string[] {
  const inOrder = (s: Scene, i: number) => s.kind[i] === KIND.component || s.kind[i] === KIND.pad;
  const objects = (s: Scene) => {
    const all = s.ids.flatMap((id, i) => (exists(s, i) ? [{
      id, label: s.labels[i], kind: s.kind[i], shape: s.shape[i], source: inOrder(s, i) ? s.source[i] : null, locked: s.locked[i], parent: s.ids[s.parent[i]!], net: s.nets[s.net[i]!]?.name, layers: s.layerSets[s.layers[i]!],
      bounds: [...s.bounds.subarray(4 * i, 4 * i + 4)], geom: [...s.geom.subarray(s.geomStart[i], s.geomStart[i + 1])],
    }] : []));
    return Object.fromEntries(all.map((o) => [o.id, o]));
  };
  const nets = (s: Scene) => s.nets.map((n, k) => ({ ...n, objects: [...s.netItems.subarray(s.netStart[k], s.netStart[k + 1])].map((i) => s.ids[i]).sort() }));
  return [...differences(objects(a), objects(b)), ...differences(nets(a), nets(b), "nets")].slice(0, 5);
}

/** Tracks and vias as they are drawn, whatever their order. */
function strokes({ model }: Pick<LiveBoard, "model">) {
  const sorted = (rows: number[][]) => rows.map((r) => r.map((v) => v.toFixed(5)).join(" ")).sort();
  const straight = ({ width, segments: s }: StrokeGroup) => Array.from({ length: s.length / 4 }, (_, k) => [width, ...s.slice(4 * k, 4 * k + 4)]);
  const tracks = model.layers.map((l) => [l.name, sorted(l.tracks.flatMap((g) => [...straight(g), ...g.polylines.map((p) => [g.width, ...p])]))]);
  return { tracks, vias: sorted(model.vias.map((v) => [v.x, v.y, v.r, v.width])) };
}

/** What is missing and what touches: how much on which net, and which objects. */
function connections(live: LiveBoard, connectivity = new Connectivity(live)) {
  const { nets, ids } = live.scene;
  const missing = nets.map((n, k) => {
    const lines = connectivity.missing.filter((m) => m.net === k);
    return [n.name, lines.length, Math.round(lines.reduce((sum, m) => sum + m.length, 0) * 1e4) / 1e4];
  });
  return { missing: missing.filter(([, count]) => count), shorts: connectivity.shorts.map(({ a, b }) => [ids[a]!, ids[b]!].sort().join()).sort() };
}

/** What the board itself has on each layer as it is drawn, whatever its order. */
function drawings({ model }: Pick<LiveBoard, "model">) {
  const text = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => (typeof x === "number" ? Number(x.toFixed(5)) : ArrayBuffer.isView(x) ? Array.from(x as Float64Array).slice(0, 8) : x));
  const sorted = (rows: readonly unknown[]) => rows.map(text).sort();
  const textOf = ({ text: value, x, y, rotation, width, height, thickness, bold, italic, align, valign, mirrored }: LayerPrims["texts"][number]) => [value, x, y, rotation, width, height, thickness, bold, italic, align, valign, mirrored];
  return model.layers.map((l) => [
    l.name, l.side, l.order, l.innerIndex,
    { filled: sorted(l.zones.filled), empty: sorted(l.zones.empty), keepouts: sorted(l.zones.keepouts), pours: sorted(l.pours.map((p) => [p.corners.length, p.corners, p.reach])) },
    { strokes: sorted(l.drawings.strokes.flatMap((g) => [...g.polylines.map((p) => [g.width, p]), ...Array.from({ length: g.segments.length / 4 }, (_, k) => [g.width, g.segments.slice(4 * k, 4 * k + 4)])])), fills: sorted(l.drawings.fills), circles: sorted(l.drawings.circles) },
    sorted(l.texts.map(textOf)),
  ]);
}

/** The outline as the engine describes it. */
const outline = ({ outline: { closed, area, bounds: b } }: LiveBoard): Pick<PCBDesign["outline"], "closed" | "area" | "bbox"> => ({ closed, area, bbox: b && { min_x: b.minX, min_y: b.minY, max_x: b.maxX, max_y: b.maxY } });
const outlineOf = ({ outline: { closed, area, bbox } }: Objects) => ({ closed, area, bbox });

/**
 * What a comparison of the two revisions says has to be what was edited: every object that the engine changed, and no
 * other. (KiCad 5 boards name objects by what they are, so there one that has changed is another one.)
 */
function compared({ before, after, live, was, fresh, source }: ReturnType<typeof edited>) {
  const next = new LiveBoard(fresh);
  // The board with its edits is the board that is saved.
  expect(compareBoards(live, next).map((d) => `${d.kind} ${d.name}: ${d.note("mm")}`).slice(0, 5)).toEqual([]);
  if (Number(source.format_version) < 20200000) return;
  const [first, start] = [new LiveBoard(was), performance.now()];
  const found = compareBoards(first, next);
  expect(performance.now() - start).toBeLessThan(2_000);
  const objects = (o: Objects) => new Map([...o.components, ...o.tracks, ...o.vias, ...o.zones, ...o.graphics, ...o.outline.graphics, ...(o.texts ?? [])].map((x) => [x.id!, x]));
  const [a, b] = [objects(before), objects(after)];
  // Pads through the board are on the copper layers that come and go. That isn't told of every part, only of the board.
  const changed = new Set([...a.keys(), ...b.keys()].filter((id) => differences(a.get(id), b.get(id)).some((d) => !/^\.pads\.\d+\.layers\./.test(d))));
  // One that was removed while a copy of it was added is still there, by another name.
  const content = (o: object) => JSON.stringify({ ...o, id: null, uuid: null });
  const gone = [...a].filter(([id]) => !b.has(id));
  for (const [id, o] of b) {
    const at = a.has(id) ? -1 : gone.findIndex(([, g]) => content(g) === content(o));
    if (at >= 0) for (const same of [id, gone.splice(at, 1)[0]![0]]) changed.delete(same);
  }
  const told = new Set(found.flatMap((d) => [...d.was.map((i) => first.scene.ids[i]!), ...d.now.map((i) => next.scene.ids[i]!)]));
  const [missed, extra] = [[...changed].filter((id) => !told.has(id)), [...told].filter((id) => !changed.has(id))];
  expect({ missed: missed.slice(0, 3).map((id) => [a.get(id), b.get(id)]), extra: extra.slice(0, 3).map((id) => differences(a.get(id), b.get(id))) }).toEqual({ missed: [], extra: [] });
}

const empty: PCBDesign = { ...(fixture as unknown as PCBDesign), tracks: [], vias: [], zones: [], graphics: [], texts: [], outline: { graphics: [], closed: false, bbox: null, area: null } };
const boards = [...ownBoards, ...realBoards];
const named = boards.length ? boards.map((b) => [path.basename(b), b] as const) : [["(no engine)", ""] as const];

function edited(file: string, what: "parts" | "copper" | "board" | Edit[]) {
  const result = engine<Result>([path.join(process.cwd(), "test/edit_parity.py"), file, typeof what === "string" ? what : "stdin"], typeof what === "string" ? undefined : Buffer.from(JSON.stringify(what)));
  const board = (objects: Objects) => openBoard({ ...empty, ...objects, source: { ...empty.source, ...result.source }, nets: result.nets.map((name, code) => ({ code, name })) });
  const live = new LiveBoard(board(result.before));
  return { ...result, live, history: new EditHistory(), was: board(result.before), fresh: board(result.after) };
}

describe.skipIf(!boards.length)("Studio and the engine edit a part the same way", () => {
  it.each(named)("%s", (_name, file) => {
    const made = edited(file, "parts");
    const { before, after, takes_net, edits, live, history, was, fresh } = made;
    live.update(history.set([{ label: "Everything", changes: edits }], 1), history);
    expect(live.components()).toHaveLength(after.components.length);
    expect(live.components().flatMap((c, i) => differences(c.source, after.components[i], c.reference)).slice(0, 5)).toEqual([]);

    // Edited object by object, or built from the engine's result: the same to pick from and the same to draw.
    expect(sceneDifferences(live.scene, fresh.scene)).toEqual([]);
    expect(differences(live.model.layers.map((l) => l.parts), fresh.model.layers.map((l) => l.parts)).slice(0, 5)).toEqual([]);
    expect(differences(live.model.holes, fresh.model.holes).slice(0, 5)).toEqual([]);
    expect(differences(outline(live), outlineOf(after))).toEqual([]);
    compared(made);

    // And back: undone, nothing is left of it.
    live.update(history.set(history.transactions, 0), history);
    expect(sceneDifferences(live.scene, was.scene)).toEqual([]);
    expect(differences(live.model.layers, was.model.layers).slice(0, 5)).toEqual([]);

    const copper = new Set(before.layers.filter((l) => l.kind === "copper").map((l) => l.name));
    expect(before.components.map((c) => c.pads.map((p) => takesNet(p, (l) => copper.has(l))))).toEqual(takes_net);
  }, 60_000);
});

/** Edits in four steps, so what is kept up to date from one to the next is put to the test as well. */
function steps(edits: readonly Edit[]) {
  const size = Math.ceil(edits.length / 4) || 1;
  return [0, 1, 2, 3].map((k) => ({ label: `${k}`, changes: edits.slice(k * size, (k + 1) * size) }));
}

describe.skipIf(!boards.length)("Studio and the engine edit zones, drawings, texts and layers the same way", () => {
  it.each(named)("%s", (_name, file) => {
    const made = edited(file, "board");
    const { before, after, edits, moves_copper, live, history, was, fresh } = made;
    const connectivity = new Connectivity(live);
    void connectivity.missing;
    const transactions = steps(edits);
    for (const cursor of [1, 2, 3, 4]) {
      live.update(history.set(transactions, cursor), history);
      void connectivity.missing;
      void live.model;
    }
    expect(sceneDifferences(live.scene, fresh.scene)).toEqual([]);
    expect(drawings(live)).toEqual(drawings(fresh));
    expect(differences(live.model.layers.map((l) => l.parts), fresh.model.layers.map((l) => l.parts)).slice(0, 5)).toEqual([]);
    expect(strokes(live)).toEqual(strokes(fresh));
    expect(live.layers).toEqual(after.layers);
    expect(differences(outline(live), outlineOf(after))).toEqual([]);
    expect(connections(live, connectivity)).toEqual(connections(new LiveBoard(fresh)));
    compared(made);

    const layer = new Map([...before.graphics, ...before.outline.graphics, ...(before.texts ?? [])].map((o) => [o.id, o.layer]));
    expect(edits.map((e) => movesCopper([e], before.layers, (id) => [layer.get(id)]))).toEqual(moves_copper);

    live.update(history.set(history.transactions, 0), history);
    expect(sceneDifferences(live.scene, was.scene)).toEqual([]);
    expect(drawings(live)).toEqual(drawings(was));
    expect(differences(live.model.layers.map((l) => l.parts), was.model.layers.map((l) => l.parts)).slice(0, 5)).toEqual([]);
    expect(live.layers).toEqual(before.layers);
    expect(differences(outline(live), outlineOf(before))).toEqual([]);
    expect(live.filling).toEqual({ by: null, outdated: false });
    expect(connections(live, connectivity)).toEqual(connections(new LiveBoard(was)));
  }, 60_000);
});

describe.skipIf(!boards.length)("the engine takes what Studio makes of zones, drawings and texts", () => {
  it.each(named)("%s", (_name, file) => {
    const { live, history } = edited(file, []);
    const { scene: s } = live;
    const own = Array.from({ length: s.count }, (_, i) => i).filter((i) => live.ownAt(i));
    const commit = (changes: Edit[]) => live.update(history.set([...history.transactions, { label: "", changes }], history.cursor + 1), history);
    const carry = (items: Item[], change: (move: Carry) => void) => {
      const move = new Carry(live, { items }, { x: 100, y: 80 }, true);
      change(move);
      commit(move.edits());
    };
    carry(copies(live, own), (move) => move.moveBy(3, -2));
    const item = (at: number): Item => ({ id: s.ids[at]!, at, own: live.ownAt(at)! });
    carry(own.filter((_, k) => k % 3 === 0).map(item), (move) => move.rotate(90));
    carry(own.filter((_, k) => k % 3 === 1).map(item), (move) => move.flip());
    carry(own.filter((_, k) => k % 3 === 2).map(item), (move) => move.moveBy(0.25, 0.5));
    // Every corner and edge, but of large shapes only some: each step costs the whole shape again.
    for (const i of own) {
      const { length } = gripsOf(live.ownAt(i)!);
      for (let k = 0; k < length; k += Math.ceil(length / 12)) {
        const grip = gripsOf(live.ownAt(i)!)[k];
        if (!grip) break; // some corners have met
        const move = new Reshape(live, i, grip, k % 2 === 0);
        move.moveBy(0.31, -0.17);
        if (!move.problem()) commit(move.edits());
      }
    }
    const changes = mergeEdits(history.transactions.flatMap((t) => t.changes));
    expect(new Set(changes.map((e) => e.kind))).toEqual(new Set(own.flatMap((i) => [`add_${KIND_NAMES[s.kind[i]!]}`, `edit_${KIND_NAMES[s.kind[i]!]}`])));
    const { fresh, after } = edited(file, changes);
    expect(sceneDifferences(live.scene, fresh.scene)).toEqual([]);
    expect(differences(outline(live), outlineOf(after))).toEqual([]);
    expect(drawings(live)).toEqual(drawings(fresh));
  }, 60_000);
});

describe.skipIf(!boards.length)("Studio and the engine edit tracks and vias the same way", () => {
  it.each(named)("%s", (_name, file) => {
    const made = edited(file, "copper");
    const { edits, live, history, was, fresh } = made;
    const connectivity = new Connectivity(live);
    expect(connections(live, connectivity)).toEqual(connections(new LiveBoard(was)));
    const transactions = steps(edits);
    for (const cursor of [1, 2, 3, 4]) {
      live.update(history.set(transactions, cursor), history);
      void connectivity.missing;
    }
    expect(sceneDifferences(live.scene, fresh.scene)).toEqual([]);
    expect(strokes(live)).toEqual(strokes(fresh));
    expect(connections(live, connectivity)).toEqual(connections(new LiveBoard(fresh)));
    compared(made);

    live.update(history.set(history.transactions, 0), history);
    expect(sceneDifferences(live.scene, was.scene)).toEqual([]);
    expect(strokes(live)).toEqual(strokes(was));
    expect(connections(live, connectivity)).toEqual(connections(new LiveBoard(was)));
  }, 60_000);
});
