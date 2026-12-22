/**
 * What the edits do to connections: copper of one net that came apart, and copper of two nets that touches now.
 *
 * Only what was edited is looked at, against the revision as it was opened. Poured copper is left out: VIA doesn't
 * keep it, and KiCad has to fill it again anyway. The connectivity of the whole board is Milestone 5.3.
 */

import type { Bounds } from "@/lib/pcb/geometry";

import type { EditHistory } from "./edits";
import { distanceTo, pointSegmentDistance } from "./hit-test";
import type { LiveBoard } from "./live-board";
import { exists, KIND, netObjects, type Scene, SHAPE } from "./scene";
import type { SpatialIndex } from "./spatial-index";

export interface ConnectionChange {
  kind: "apart" | "touching";
  text: string;
  /** What to show, as indices into the scene. */
  objects: number[];
}

const EPS = 1e-6;
const isCopper = (s: Scene, i: number) => s.kind[i]! <= KIND.track; // pads, vias and tracks
const shareLayer = (s: Scene, i: number, j: number) => s.layers[i] === s.layers[j] ? s.layerSets[s.layers[i]!]!.length > 0 : s.layerSets[s.layers[i]!]!.some((l) => s.layerSets[s.layers[j]!]!.includes(l));
const box = (s: Scene, i: number): Bounds => ({ minX: s.bounds[4 * i]!, minY: s.bounds[4 * i + 1]!, maxX: s.bounds[4 * i + 2]!, maxY: s.bounds[4 * i + 3]! });

/** An object as lines, and how far its copper reaches around them. Polygons are filled. */
function lines(s: Scene, i: number): { at: number[]; reach: number; filled: boolean } {
  const g = s.geom.subarray(s.geomStart[i]!, s.geomStart[i + 1]!);
  switch (s.shape[i]) {
    case SHAPE.capsule:
      return { at: [g[0]!, g[1]!, g[2]!, g[3]!], reach: g[4]!, filled: false };
    case SHAPE.disc:
      return { at: [g[0]!, g[1]!, g[0]!, g[1]!], reach: g[2]!, filled: false };
    case SHAPE.polyline: {
      const at: number[] = [];
      for (let k = 1; k + 3 < g.length; k += 2) at.push(g[k]!, g[k + 1]!, g[k + 2]!, g[k + 3]!);
      return { at, reach: g[0]!, filled: false };
    }
    default: {
      const at: number[] = [];
      for (let k = 0, j = g.length - 2; k < g.length; j = k, k += 2) at.push(g[j]!, g[j + 1]!, g[k]!, g[k + 1]!);
      return { at, reach: 0, filled: true };
    }
  }
}

function segmentDistance(a: number[], i: number, b: number[], j: number): number {
  const [ax, ay, bx, by] = [a[i]!, a[i + 1]!, a[i + 2]!, a[i + 3]!];
  const [cx, cy, dx, dy] = [b[j]!, b[j + 1]!, b[j + 2]!, b[j + 3]!];
  const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  if (side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 && side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0) return 0;
  return Math.min(
    pointSegmentDistance(ax, ay, cx, cy, dx, dy), pointSegmentDistance(bx, by, cx, cy, dx, dy),
    pointSegmentDistance(cx, cy, ax, ay, bx, by), pointSegmentDistance(dx, dy, ax, ay, bx, by),
  );
}

/** Whether two pieces of copper touch, going by their exact shapes. */
export function touches(s: Scene, i: number, j: number): boolean {
  const [a, b] = [lines(s, i), lines(s, j)];
  if (a.filled && distanceTo(s, i, b.at[0]!, b.at[1]!) <= b.reach + EPS) return true;
  if (b.filled && distanceTo(s, j, a.at[0]!, a.at[1]!) <= a.reach + EPS) return true;
  const reach = a.reach + b.reach + EPS;
  for (let p = 0; p < a.at.length; p += 4) for (let q = 0; q < b.at.length; q += 4) if (segmentDistance(a.at, p, b.at, q) <= reach) return true;
  return false;
}

/** Pads, vias and tracks of a net, each with the island of touching copper it belongs to. */
function islands(s: Scene, index: SpatialIndex, net: number): Map<number, number> {
  const up = new Map<number, number>();
  for (const i of netObjects(s, net)) if (isCopper(s, i)) up.set(i, i);
  const root = (i: number): number => {
    let r = i;
    while (up.get(r) !== r) r = up.get(r)!;
    up.set(i, r);
    return r;
  };
  for (const i of up.keys()) {
    index.each(box(s, i), (j) => {
      if (j > i && s.net[j] === net && isCopper(s, j) && shareLayer(s, i, j) && root(i) !== root(j) && touches(s, i, j)) up.set(root(j), root(i));
    });
  }
  return new Map([...up.keys()].map((i) => [i, root(i)]));
}

function name(s: Scene, i: number): string {
  if (s.kind[i] === KIND.pad) return s.labels[i]!;
  return s.kind[i] === KIND.via ? "a via" : `a track on ${s.layerSets[s.layers[i]!]![0]}`;
}
const withNet = (s: Scene, i: number) => `${name(s, i)} (${s.net[i]! >= 0 ? s.nets[s.net[i]!]!.name : "no net"})`;

/** A group by its pads, or by one of its other objects when it has none. */
function names(s: Scene, items: readonly number[]): string {
  const pads = items.filter((i) => s.kind[i] === KIND.pad).map((i) => s.labels[i]!);
  if (!pads.length) return name(s, items.find((i) => s.kind[i] === KIND.via) ?? items[0]!);
  const shown = pads.slice(0, 3).join(", ");
  return pads.length > 3 ? `${shown} and ${pads.length - 3} more` : shown;
}

/** Items that share a key, together. */
function grouped(items: Iterable<number>, key: (i: number) => number): number[][] {
  const groups = new Map<number, number[]>();
  for (const i of items) {
    const g = groups.get(key(i));
    if (g) g.push(i);
    else groups.set(key(i), [i]);
  }
  return [...groups.values()];
}

export function connectionChanges(live: LiveBoard, history: EditHistory): ConnectionChange[] {
  const { scene: s, original: o } = live;
  const edited = new Set<number>();
  for (const id of history.edited()) {
    const i = live.find(id);
    if (i === undefined) continue;
    if (isCopper(s, i)) edited.add(i);
    for (let k = i + 1; k < s.count && s.parent[k] === i; k++) edited.add(k);
  }
  if (!edited.size) return [];
  const before = live.originalIndex;
  const out: ConnectionChange[] = [];

  const nets = new Set<number>();
  for (const i of edited) for (const n of [s.net[i]!, i < o.count ? o.net[i]! : -1]) if (n >= 0) nets.add(n);
  for (const net of nets) {
    const was = islands(o, before, net);
    const now = islands(s, live.index, net);
    for (const members of grouped(was.keys(), (i) => was.get(i)!)) {
      const pads = (items: number[]) => items.filter((i) => s.kind[i] === KIND.pad).length;
      const [main, ...rest] = grouped(members.filter((i) => now.has(i)), (i) => now.get(i)!).sort((a, b) => pads(b) - pads(a) || b.length - a.length);
      for (const piece of rest) out.push({ kind: "apart", text: `${s.nets[net]!.name}: ${names(s, piece)} no longer connected to ${names(s, main!)}`, objects: piece });
    }
  }

  for (const i of edited) {
    if (!exists(s, i)) continue;
    live.index.each(box(s, i), (j) => {
      if (j === i || (edited.has(j) && j < i) || !isCopper(s, j) || s.net[i] === s.net[j] || !shareLayer(s, i, j)) return;
      if (s.parent[i]! >= 0 && s.parent[i] === s.parent[j]) return; // pads of one footprint: its own business
      if (!touches(s, i, j)) return;
      const already = i < o.count && j < o.count && o.net[i] !== o.net[j] && shareLayer(o, i, j) && touches(o, i, j);
      if (!already) out.push({ kind: "touching", text: `${withNet(s, i)} touches ${withNet(s, j)}`.replace(/^a /, "A "), objects: [i, j] });
    });
  }
  return out;
}
