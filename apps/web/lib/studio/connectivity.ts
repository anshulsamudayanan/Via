/**
 * Which copper of a net hangs together, what is missing, and which nets touch, by the rules KiCad uses.
 *
 * The same rules as via_pcb/analysis/connectivity.py, where they are written down; both are held to KiCad's own counts by
 * tests/engineering/fixtures/kicad_connectivity.json. The whole board is worked out once, then an edit only costs the
 * nets that it changed.
 */

import Delaunator from "delaunator";

import { areaOf, type Copper } from "./copper";
import { distanceTo } from "./hit-test";
import type { LiveBoard } from "./live-board";
import { KIND, netObjects, type Scene } from "./scene";
import { overlap, touch } from "./shapes";
import type { SpatialIndex } from "./spatial-index";

/** Copper: an object of the scene, or `~k` for island k of its pours. */
export type Piece = number;

export interface End {
  x: number;
  y: number;
  piece: Piece;
  /** Which of the net's groups it is in. */
  group: number;
}

/** A connection that has to be made. All of a net's are the shortest set of lines that would join its copper. */
export interface Missing {
  net: number;
  length: number;
  from: End;
  to: End;
  /** The edits took this apart. */
  apart: boolean;
}

/** Copper of two nets that touches. */
export interface Short {
  a: number;
  b: number;
  /** The edits brought it together. */
  made: boolean;
}

interface Board {
  scene: Scene;
  index: SpatialIndex;
  copper: Copper;
}

type Pours = Record<"now" | "before", Scene["pours"]>;

const boxOf = ({ bounds: b }: Scene, i: number) => ({ minX: b[4 * i]!, minY: b[4 * i + 1]!, maxX: b[4 * i + 2]!, maxY: b[4 * i + 3]! });

/** Sets that grow together, each known by one of its members. */
class Union {
  private readonly up: number[];
  constructor(count: number) {
    this.up = Array.from({ length: count }, (_, k) => k);
  }
  root(k: number): number {
    const { up } = this;
    while (up[k] !== k) k = up[k] = up[up[k]!]!;
    return k;
  }
  /** Returns the member that stands for both from now on. */
  join(a: number, b: number): number {
    return (this.up[this.root(b)] = this.root(a));
  }
}

/** The copper of a net in pieces that hang together, largest group first. */
export function groupsOf({ scene: s, index, copper }: Board, net: number): Piece[][] {
  const pieces: Piece[] = netObjects(s, net).filter((i) => copper.on(i));
  const place = new Map(pieces.map((i, k) => [i, k]));
  const objects = pieces.length;
  const { pours } = s;
  for (let k = 0; k < pours.length; k++) if (s.net[pours[k]!.zone] === net) pieces.push(~k);
  const sets = new Union(pieces.length);

  for (let a = 0; a < objects; a++) {
    const i = pieces[a]!;
    const on = copper.on(i);
    index.each(boxOf(s, i), (j) => {
      if (j <= i || s.net[j] !== net || !(copper.on(j) & on)) return;
      const b = place.get(j)!;
      if (sets.root(a) !== sets.root(b) && touch(copper.shape(i), copper.shape(j))) sets.join(a, b);
    });
  }
  for (let a = objects; a < pieces.length; a++) {
    const pour = pours[~pieces[a]!]!;
    const on = copper.mask(pour.layers);
    const area = areaOf(pour);
    for (let b = 0; b < a; b++) {
      if (sets.root(a) === sets.root(b)) continue;
      const other = pieces[b]!;
      const joined = other >= 0
        ? copper.on(other) & on && overlap(area.box, boxOf(s, other)) && area.touches(copper.shape(other))
        : copper.mask(pours[~other]!.layers) & on && pours[~other]!.zone !== pour.zone && area.meets(areaOf(pours[~other]!));
      if (joined) sets.join(a, b);
    }
  }

  const groups = new Map<number, Piece[]>();
  pieces.forEach((p, k) => {
    const g = groups.get(sets.root(k));
    if (g) g.push(p);
    else groups.set(sets.root(k), [p]);
  });
  // An island that touches nothing was left there on purpose: KiCad doesn't call it unconnected either.
  return [...groups.values()].filter((g) => g.length > 1 || g[0]! >= 0).sort((a, b) => b.length - a.length);
}

/** Where a connection to a piece may end: a pad's or via's centre, a track's ends, the corners of anything else. */
function anchors({ scene: s, copper }: Board, piece: Piece, add: (x: number, y: number) => void): void {
  if (piece >= 0 && s.kind[piece] === KIND.pad) {
    const { x, y } = copper.pad(piece).position;
    return add(x, y);
  }
  const line = piece < 0 ? s.pours[~piece]!.corners : copper.shape(piece).line;
  const step = s.kind[piece] === KIND.via ? Infinity : s.kind[piece] === KIND.track ? line.length - 2 : 2;
  for (let k = 0; k < line.length; k += step) add(line[k]!, line[k + 1]!);
}

/**
 * The shortest set of straight lines that would join the groups, shortest first (a minimum spanning tree).
 *
 * All of them are sides of the triangles that a Delaunay triangulation makes of the points, which is how KiCad finds
 * them too: the thousands of corners of a ground pour cost next to nothing that way.
 */
export function linesBetween(board: Board, groups: readonly Piece[][]): Omit<Missing, "net" | "apart">[] {
  if (groups.length < 2) return [];
  const lines: Omit<Missing, "net" | "apart">[] = [];
  const line = (a: End, b: End) => {
    if (a.group === b.group) return;
    const [from, to] = a.group > b.group ? [a, b] : [b, a]; // from the smaller piece to the larger one
    lines.push({ from, to, length: Math.hypot(a.x - b.x, a.y - b.y) });
  };
  // One point per place, to the nanometre that KiCad counts in. What else is there needs a line of no length.
  const nm = (v: number) => Math.round(v * 1e6);
  const places = new Map<string, End>();
  groups.forEach((pieces, group) => {
    for (const piece of pieces) {
      anchors(board, piece, (x, y) => {
        const key = `${nm(x)} ${nm(y)}`;
        const there = places.get(key);
        if (there) line(there, { x, y, piece, group });
        else places.set(key, { x, y, piece, group });
      });
    }
  });
  const points = [...places.values()];
  const { triangles, halfedges, hull } = Delaunator.from(points, (p) => nm(p.x), (p) => nm(p.y));
  triangles.forEach((k, e) => {
    if (e > halfedges[e]!) line(points[k]!, points[triangles[e % 3 === 2 ? e - 2 : e + 1]!]!);
  });
  // Points on one straight line make no triangles, but the hull has them in order.
  if (!triangles.length) for (let k = 1; k < hull.length; k++) line(points[hull[k - 1]!]!, points[hull[k]!]!);

  const sets = new Union(groups.length);
  return lines.sort((p, q) => p.length - q.length).filter(({ from, to }) => {
    if (sets.root(from.group) === sets.root(to.group)) return false;
    sets.join(from.group, to.group);
    return true;
  });
}

/** Marks the lines that join what was one piece before: as many as it takes to put every such piece together again. */
function markApart(lines: readonly Omit<Missing, "apart">[], now: readonly Piece[][], before: readonly Piece[][], pours: Pours): Missing[] {
  // An object keeps its index, but the islands may have been counted anew.
  const was = new Map(before.flatMap((g, k) => g.map((p) => [p < 0 ? pours.before[~p]! : p, k] as const)));
  const parts = now.map((g) => new Set(g.flatMap((p) => was.get(p < 0 ? pours.now[~p]! : p) ?? [])));
  const sets = new Union(now.length);
  return lines.map((line) => {
    const [a, b] = [sets.root(line.from.group), sets.root(line.to.group)];
    const [mine, theirs] = [parts[a]!, parts[b]!];
    const apart = [...theirs].some((k) => mine.has(k));
    const root = sets.join(a, b);
    parts[root] = new Set([...mine, ...theirs]);
    return { ...line, apart };
  });
}

/** A track or via with the tracks and vias that it leads to without passing a pad. */
export function chainOf(board: Board, from: number): number[] {
  const { scene: s, index, copper } = board;
  const holds = (i: number, x: number, y: number) => distanceTo(s, i, x, y) <= 1e-6;
  const inPad = (x: number, y: number, on: number, net: number) => {
    let found = false;
    index.each({ minX: x, minY: y, maxX: x, maxY: y }, (k) => (found ||= s.kind[k] === KIND.pad && s.net[k] === net && Boolean(copper.on(k) & on) && holds(k, x, y)));
    return found;
  };
  const chain = new Set([from]);
  // It grows while it is gone through.
  for (const i of chain) {
    index.each(boxOf(s, i), (j) => {
      const on = copper.on(i) & copper.on(j);
      if (chain.has(j) || s.net[j] !== s.net[i] || !on || (s.kind[j] !== KIND.track && s.kind[j] !== KIND.via)) return;
      let joined = false;
      for (const k of [i, j]) anchors(board, k, (x, y) => (joined ||= holds(i, x, y) && holds(j, x, y) && !inPad(x, y, on, s.net[i]!)));
      if (joined) chain.add(j);
    });
  }
  return [...chain];
}

/** Whether objects i and j are copper of different nets that touches. Pads of one footprint are its own business. */
function shorted({ scene: s, copper }: Pick<Board, "scene" | "copper">, i: number, j: number): boolean {
  return s.net[i] !== s.net[j] && Boolean(copper.on(i) & copper.on(j)) && (s.parent[i]! < 0 || s.parent[i] !== s.parent[j]) && touch(copper.shape(i), copper.shape(j));
}

/** The connections of a board, kept up to date with its edits. */
export class Connectivity {
  private readonly nets: { missing: readonly Missing[]; groups: readonly Piece[][] }[] = [];
  private found: Short[] = [];
  private readonly before = new Map<number, Piece[][]>();
  private all: Missing[] = [];
  private started = false;

  constructor(private readonly live: LiveBoard) {}

  /** What is missing on the whole board, net by net. Nets whose pours aren't known are left out: `Scene.unknownPours`. */
  get missing(): readonly Missing[] {
    this.refresh();
    return this.all;
  }

  get shorts(): readonly Short[] {
    this.refresh();
    return this.found;
  }

  groups(net: number): readonly Piece[][] {
    this.refresh();
    return this.nets[net]!.groups;
  }

  /** Places on the net's copper that a piece isn't connected to: x and y of each. */
  pointsBeyond(net: number, piece: Piece | null): number[] {
    const { scene, index, copper } = this.live;
    const points: number[] = [];
    if (scene.unknownPours.includes(net)) return points;
    for (const group of this.groups(net)) if (piece === null || !group.includes(piece)) for (const p of group) anchors({ scene, index, copper }, p, (x, y) => void points.push(x, y));
    return points;
  }

  private refresh(): void {
    const { live } = this;
    const { objects, nets } = live.takeChanges();
    if (this.started && !objects.size && !nets.size) return;
    const { scene, index, copper } = live;
    const board = { scene, index, copper };
    const unknown = new Set(scene.unknownPours);
    const original = { scene: live.original, copper: live.originalCopper };

    for (const net of this.started ? nets : scene.nets.keys()) {
      const groups = groupsOf(board, net);
      const lines = unknown.has(net) ? [] : linesBetween(board, groups).map((l) => ({ ...l, net }));
      let missing: Missing[] = lines.map((l) => ({ ...l, apart: false }));
      if (lines.length && nets.has(net)) {
        if (!this.before.has(net)) this.before.set(net, groupsOf({ ...original, index: live.originalIndex }, net));
        missing = markApart(lines, groups, this.before.get(net)!, { now: scene.pours, before: original.scene.pours });
      }
      this.nets[net] = { groups, missing };
    }
    this.all = this.nets.flatMap((n) => n.missing);

    this.found = this.found.filter((s) => !objects.has(s.a) && !objects.has(s.b));
    for (const i of this.started ? objects : scene.net.keys()) {
      if (!copper.on(i)) continue;
      index.each(boxOf(scene, i), (j) => {
        // Every pair once: from its first object, or from the only one that was changed.
        if (j === i || (j < i && (!this.started || objects.has(j))) || !shorted(board, i, j)) return;
        const made = i >= original.scene.count || j >= original.scene.count || !shorted(original, i, j);
        this.found.push({ a: i, b: j, made });
      });
    }
    this.started = true;
  }
}

// ------------------------------------------------------------------ in words

function name(s: Scene, i: Piece): string {
  if (i < 0) return `the pour on ${s.layerSets[s.pours[~i]!.layers]![0]}`;
  if (s.kind[i] === KIND.pad) return s.labels[i]!.replace(/\.$/, ""); // a pad without a number
  if (s.kind[i] === KIND.via) return "a via";
  return `a ${s.kind[i] === KIND.track ? "track" : "drawing"} on ${s.layerSets[s.layers[i]!]![0]}`;
}

/** Objects to select for pieces of copper: for a pour, its zone. */
export const objectsOf = ({ pours }: Scene, pieces: readonly Piece[]): number[] => [...new Set(pieces.map((p) => (p < 0 ? pours[~p]!.zone : p)))];

/** One end of a missing connection: a pad, or other copper with a pad that it leads to. */
function endName(s: Scene, { piece }: End, group: readonly Piece[]): string {
  if (piece >= 0 && s.kind[piece] === KIND.pad) return s.labels[piece]!;
  const pad = group.find((p) => p >= 0 && s.kind[p] === KIND.pad);
  return `${name(s, piece)}${pad === undefined ? "" : ` from ${s.labels[pad]}`}`;
}

/** A missing connection: "R1.2 to C1.1". `groups`: those of its net. */
export const missingText = (s: Scene, { from, to }: Pick<Missing, "from" | "to">, groups: readonly Piece[][]): string => `${endName(s, from, groups[from.group]!)} to ${endName(s, to, groups[to.group]!)}`;

/** An object with its net: "R1.2 (SIG)", "a track on F.Cu (VCC)". */
export const named = (s: Scene, i: number): string => `${name(s, i)} (${s.net[i]! >= 0 ? s.nets[s.net[i]!]!.name : "no net"})`;

export const shortText = (s: Scene, { a, b }: Short): string => `${named(s, a)} touches ${named(s, b)}`.replace(/^a /, "A ");
