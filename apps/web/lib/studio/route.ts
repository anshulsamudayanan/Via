/**
 * A track that is being drawn: click by click, layer by layer, until it goes on the board as one step.
 *
 * It knows the board but nothing of the screen or the history: that is routing.ts. New tracks are straight and new
 * vias go through the whole board. Nothing is moved out of the way.
 */

import type { DesignConstraintsSummary, Point } from "@via/types";

import { uuid } from "@/lib/uuid";

import { type Clearance, classRule, type Conflict, KICAD_DEFAULTS } from "./clearance";
import { round6 } from "./component-state";
import type { Connectivity, Piece } from "./connectivity";
import type { Edit } from "./edits";
import { distanceTo } from "./hit-test";
import type { LiveBoard } from "./live-board";
import type { Snap } from "./motion";
import { exists, KIND, netObjects, SHAPE } from "./scene";
import { disc, gap, pointSegmentDistance, segment } from "./shapes";

/** The angles that tracks turn at: 45° steps, right angles, or any. */
export const CORNERS = [45, 90, 0] as const;
export type Corners = (typeof CORNERS)[number];

export interface ViaSize {
  diameter: number;
  drill: number;
}

export interface Style {
  width: number;
  via: ViaSize;
  corners: Corners;
}

/** A straight piece of the route. */
export interface Leg {
  start: Point;
  end: Point;
  width: number;
  layer: string;
}

/** Where a route begins. */
export interface Start {
  at: Point;
  /** The copper that it begins on, if it does. */
  piece: Piece | null;
  /** The layers that it can begin on, one bit each. */
  on: number;
  layer: string;
  /** Index into the scene's nets, or -1. */
  net: number;
}

/** The route up to a click. */
interface Step {
  legs: readonly Leg[];
  vias: readonly (Point & ViaSize)[];
  at: Point;
  layer: string;
  /** Layers that it can go on from here without another via, one bit each. */
  on: number;
}

const EPS = 1e-6;
const same = (a: Point, b: Point) => Math.abs(a.x - b.x) <= EPS && Math.abs(a.y - b.y) <= EPS;
/** 1 for two directions that are the same, -1 for opposite ones. */
function agreement(a: { start: Point; end: Point }, b: { start: Point; end: Point }): number {
  const [ax, ay, bx, by] = [a.end.x - a.start.x, a.end.y - a.start.y, b.end.x - b.start.x, b.end.y - b.start.y];
  return (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by));
}

/** The corners of a track from a to b that turns at these angles. There are two ways to go, unless one straight piece does. */
export function bend(a: Point, b: Point, corners: Corners, second = false): Point[] {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const [w, h] = [Math.abs(dx), Math.abs(dy)];
  if (!corners || w <= EPS || h <= EPS || (corners === 45 && Math.abs(w - h) <= EPS)) return [a, b];
  if (corners === 90) return [a, second ? { x: a.x, y: b.y } : { x: b.x, y: a.y }, b];
  // Straight, then at 45°; or the other way round.
  const slant = Math.min(w, h);
  const [x, y] = [Math.sign(dx) * slant, Math.sign(dy) * slant];
  return [a, second ? { x: round6(a.x + x), y: round6(a.y + y) } : { x: round6(b.x - x), y: round6(b.y - y) }, b];
}

/** Adds pieces to a route. One that goes straight on makes the last one longer. */
function joined(legs: readonly Leg[], more: readonly Leg[]): Leg[] {
  const out = [...legs];
  for (const leg of more) {
    const last = out.at(-1);
    if (last && last.layer === leg.layer && last.width === leg.width && same(last.end, leg.start) && agreement(last, leg) > 1 - 1e-12) out[out.length - 1] = { ...last, end: leg.end };
    else out.push(leg);
  }
  return out;
}

export class Route {
  readonly net: number;
  /** Where the pointer is, or the copper that it has come to. */
  end: Point;
  /** The copper of the net that the route would end on. */
  target: number | null = null;
  /** From the last click to `end`, and what is wrong with each piece. */
  path: Leg[] = [];
  conflicts: (Conflict | null)[] = [];
  /** The layer on the other side of the via that the next click places. */
  via: string | null = null;
  viaConflict: Conflict | null = null;
  layer: string;

  private readonly steps: Step[];
  /** Which of the two ways it goes: the one that turns off, or the straighter one. */
  private turns = false;
  /** That was chosen by the person, so it stays. */
  private chosen = false;
  /** Places of the net's copper that isn't connected to where the route began: x and y of each. */
  private readonly open: readonly number[];

  constructor(
    private readonly live: LiveBoard,
    private readonly clearance: Clearance,
    connectivity: Connectivity,
    readonly start: Start,
    public style: Style,
  ) {
    const { at, on, layer, net, piece } = start;
    this.net = net;
    this.layer = layer;
    this.end = at;
    this.steps = [{ legs: [], vias: [], at, layer, on }];
    this.open = net < 0 ? [] : connectivity.pointsBeyond(net, piece);
  }

  private get step(): Step {
    return this.steps.at(-1)!;
  }
  /** What has been clicked so far. */
  get legs(): readonly Leg[] {
    return this.step.legs;
  }
  get vias(): readonly (Point & ViaSize)[] {
    return this.step.vias;
  }
  /** Where the last click was. */
  get last(): Point {
    return this.step.at;
  }
  /** Since the one that it began with. */
  get clicks(): number {
    return this.steps.length - 1;
  }

  get length(): number {
    return [...this.legs, ...this.path].reduce((sum, l) => sum + Math.hypot(l.end.x - l.start.x, l.end.y - l.start.y), 0);
  }

  /** What is wrong with what is being drawn: of several things, the one that lacks the most space. */
  get conflict(): Conflict | null {
    const lack = (c: Conflict) => c.needed - c.gap;
    return [...this.conflicts, this.viaConflict].reduce((worst, c) => (c && (!worst || lack(c) > lack(worst)) ? c : worst), null);
  }

  /** The closest place that still has to be connected, or null when there is none. */
  get guide(): Point | null {
    if (this.target !== null) return null;
    let [best, nearest] = [Infinity, null as Point | null];
    for (let k = 0; k < this.open.length; k += 2) {
      const d = Math.hypot(this.open[k]! - this.end.x, this.open[k + 1]! - this.end.y);
      if (d < best) [best, nearest] = [d, { x: this.open[k]!, y: this.open[k + 1]! }];
    }
    return nearest;
  }

  // ---------------------------------------------------------------- the pointer

  /** The pointer is at x, y, which `snap` puts on the grid. Copper of the net within `tolerance` mm attracts it. */
  aim(x: number, y: number, snap: Snap, tolerance: number): void {
    const { live, start, net } = this;
    const { scene: s, index, copper } = live;
    // A via can end on the copper of either layer.
    const on = copper.layers([this.layer, this.via ?? this.layer]);
    let best: { object: number; hold: Foothold; far: number } | null = null as { object: number; hold: Foothold; far: number } | null;
    index.each({ minX: x - tolerance, minY: y - tolerance, maxX: x + tolerance, maxY: y + tolerance }, (i) => {
      if (s.net[i] !== net || !(copper.on(i) & on) || distanceTo(s, i, x, y) > tolerance) return;
      if (s.kind[i] === KIND.track && i === start.piece) return; // back along the track it came from
      const hold = foothold(live, i, x, y, snap, tolerance);
      const far = hold && Math.hypot(hold.at.x - x, hold.at.y - y);
      if (hold && (!best || hold.rank < best.hold.rank || (hold.rank === best.hold.rank && far! < best.far))) best = { object: i, hold, far: far! };
    });
    const [gx, gy] = snap(x, y);
    this.target = best?.object ?? null;
    this.end = best?.hold.at ?? { x: round6(gx), y: round6(gy) };
    this.update();
  }

  /** The pointer isn't anywhere: nothing is drawn beyond the last click. */
  rest(): void {
    this.target = null;
    this.end = this.last;
    this.update();
  }

  /** Works out the way to `end`, and what is wrong with it. */
  private update(): void {
    const { live, clearance, net, step, style, layer, end, via } = this;
    const came = this.arrival();
    const way = (second: boolean): Leg[] => {
      const at = bend(step.at, end, style.corners, second);
      return at.slice(1).flatMap((p, k) => (same(at[k]!, p) ? [] : [{ start: at[k]!, end: p, width: style.width, layer }]));
    };
    const straightness = ([leg]: Leg[]) => (came && leg ? agreement(came, leg) : 0);
    const on = live.copper.layers([layer]);
    const check = (path: Leg[]) => path.map(({ start: a, end: b, width }) => clearance.check({ shape: segment(a.x, a.y, b.x, b.y, width / 2), on, net }));
    // The way that goes on straightest, unless only the other one is free.
    let [first, second] = [way(false), way(true)];
    if (straightness(second) > straightness(first) + 1e-9) [first, second] = [second, first];
    if (!this.chosen) this.turns = false;
    this.path = this.turns ? second : first;
    this.conflicts = check(this.path);
    if (!this.chosen && this.conflicts.some(Boolean)) {
      const conflicts = check(second);
      if (!conflicts.some(Boolean)) [this.path, this.conflicts, this.turns] = [second, conflicts, true];
    }

    this.viaConflict = null;
    if (via === null) return;
    const hole = disc(end.x, end.y, style.via.drill / 2);
    this.viaConflict = clearance.check({ shape: disc(end.x, end.y, style.via.diameter / 2), on: -1, net, hole });
    for (const v of step.vias) this.viaConflict ??= clearance.holes(gap(hole, disc(v.x, v.y, v.drill / 2)));
  }

  /** The piece that leads to the last click: of the route, or a track that it began at the end of. */
  private arrival(): { start: Point; end: Point } | null {
    const { live, start: { piece, at }, legs } = this;
    if (legs.length) return legs.at(-1)!.layer === this.layer ? legs.at(-1)! : null;
    if (piece === null || live.scene.kind[piece] !== KIND.track || live.scene.shape[piece] !== SHAPE.capsule) return null;
    const t = live.track(piece);
    return same(t.end, at) ? t : same(t.start, at) ? { start: t.end, end: t.start } : null;
  }

  // ---------------------------------------------------------------- what can be done

  /** Keeps what is drawn up to `end`. "ended": it has come to other copper of its net. "nothing": it hasn't gone anywhere. */
  fix(): "fixed" | "ended" | "nothing" {
    const { path, via, end, style, step, layer, target, start } = this;
    if (!path.length && via === null) return "nothing";
    this.steps.push({
      legs: joined(step.legs, path),
      vias: via === null ? step.vias : [...step.vias, { x: end.x, y: end.y, ...style.via }],
      at: end,
      layer: via ?? layer,
      on: via === null ? this.live.copper.layers([layer]) : -1,
    });
    this.resume();
    return target === null || target === start.piece ? "fixed" : "ended";
  }

  /** Takes back the last click. False when there is none. */
  back(): boolean {
    if (this.steps.length === 1) return false;
    this.steps.pop();
    this.resume();
    return true;
  }

  private resume(): void {
    this.layer = this.step.layer;
    this.via = null;
    this.chosen = false;
    this.update();
  }

  /** Goes the other way round to where the pointer is. */
  swap(): void {
    this.turns = !this.turns;
    this.chosen = true;
    this.update();
  }

  /** Goes on on another layer: at once where the copper reaches it already, else through a via at the next click. */
  setLayer(name: string): void {
    const { copper } = this.live;
    if (this.step.on & copper.layers([name])) {
      this.layer = name;
      this.via = null;
    } else this.via = name === this.layer ? null : name;
    this.update();
  }

  /** Puts a via at the next click, or doesn't after all. */
  toggleVia(): void {
    const { stack } = this.live;
    const [top, bottom] = [stack[0]!, stack.at(-1)!];
    this.via = this.via === null && top !== bottom ? (this.layer === top ? bottom : top) : null;
    this.update();
  }

  restyle(style: Style): void {
    this.style = style;
    this.update();
  }

  /** Whether a track of the net is there already, as wide or wider. */
  private isThere({ start, end, width, layer }: Leg): boolean {
    const { live } = this;
    const { scene: s, index, copper } = live;
    const on = copper.layers([layer]);
    let found = false;
    index.each({ minX: Math.min(start.x, end.x), minY: Math.min(start.y, end.y), maxX: Math.max(start.x, end.x), maxY: Math.max(start.y, end.y) }, (i) => {
      if (found || s.net[i] !== this.net || s.kind[i] !== KIND.track || s.shape[i] !== SHAPE.capsule || !(copper.on(i) & on)) return;
      const t = live.track(i);
      const room = (t.width - width) / 2 + EPS;
      found = [start, end].every((p) => pointSegmentDistance(p.x, p.y, t.start.x, t.start.y, t.end.x, t.end.y) <= room);
    });
    return found;
  }

  /** What puts everything that was clicked on the board, without tracks that would only double others. */
  edits(): Edit[] {
    const name = this.live.scene.nets[this.net]?.name ?? "";
    const target = (kind: "track" | "via") => ({ kind, id: uuid(), label: name.slice(0, 300) });
    return [
      ...this.legs.filter((leg) => !this.isThere(leg)).map((leg): Edit => ({ kind: "add_track", target: target("track"), after: { ...leg, net: name } })),
      ...this.vias.map((v): Edit => ({ kind: "add_via", target: target("via"), after: { ...v, net: name } })),
    ];
  }
}

interface Foothold {
  at: Point;
  /** Lower ones are better to connect to. */
  rank: number;
}

/** Where a track is attached to a pad, via or track that the pointer is at: its middle, its nearer end, or a place along it. */
export function foothold(live: LiveBoard, i: number, x: number, y: number, snap: Snap, tolerance: number): Foothold | null {
  const { scene: s, copper } = live;
  if (s.kind[i] === KIND.pad) return { at: { ...copper.pad(i).position }, rank: 0 };
  if (s.kind[i] === KIND.via) return { at: { x: live.via(i).x, y: live.via(i).y }, rank: 0 };
  if (s.kind[i] !== KIND.track) return null;
  const { start, end, width } = live.track(i);
  const far = (p: Point) => Math.hypot(p.x - x, p.y - y);
  const near = far(start) <= far(end) ? start : end;
  return far(near) <= Math.max(tolerance, width / 2) ? { at: near, rank: 1 } : { at: onto(copper.shape(i).line, ...snap(x, y)), rank: 2 };
}

/** The point of a line that is closest to x, y. */
export function onto(line: ArrayLike<number>, x: number, y: number): Point {
  let [best, at] = [Infinity, { x, y }];
  for (let k = 0; k + 3 < line.length; k += 2) {
    const [ax, ay] = [line[k]!, line[k + 1]!];
    const [dx, dy] = [line[k + 2]! - ax, line[k + 3]! - ay];
    const t = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0), 1);
    const far = Math.hypot(ax + t * dx - x, ay + t * dy - y);
    if (far < best) [best, at] = [far, { x: round6(ax + t * dx), y: round6(ay + t * dy) }];
  }
  return at;
}

// ------------------------------------------------------------------ sizes

/** A size, and in words where it comes from. */
export type Chosen<T> = T & { from: string };

/** The value that occurs most often. */
export function usual<T>(values: Iterable<T>): T | null {
  const count = new Map<T, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  let best: T | null = null;
  for (const [v, n] of count) if (best === null || n > count.get(best)!) best = v;
  return best;
}

function* existing(live: LiveBoard, kind: number, net: number | null): Generator<number> {
  const { scene: s } = live;
  for (const i of net === null ? s.kind.keys() : net < 0 ? [] : netObjects(s, net)) if (s.kind[i] === kind && exists(s, i)) yield i;
}

const nameOf = (live: LiveBoard, net: number) => live.scene.nets[net]?.name ?? null;
const rulesOf = (live: LiveBoard): DesignConstraintsSummary => live.board.info.constraints;

/** How wide a new track is. `piece`: what it begins on. */
export function trackWidth(live: LiveBoard, net: number, piece: Piece | null, typed: number | null): Chosen<{ width: number }> {
  if (typed !== null) return { width: typed, from: "as typed" };
  if (piece !== null && live.scene.kind[piece] === KIND.track) return { width: live.track(piece).width, from: "as the track it begins on" };
  const rule = classRule(rulesOf(live), nameOf(live, net), "track_width");
  if (rule) return { width: rule.value, from: `net class ${rule.name}` };
  const most = (of: number | null) => usual([...existing(live, KIND.track, of)].map((i) => live.track(i).width));
  const [own, any] = [most(net), most(null)];
  if (own !== null) return { width: own, from: "most used on this net" };
  return any === null ? { width: KICAD_DEFAULTS.track_width, from: "KiCad's default" } : { width: any, from: "most used on this board" };
}

export function viaSize(live: LiveBoard, net: number, typed: ViaSize | null): Chosen<ViaSize> {
  if (typed) return { ...typed, from: "as typed" };
  const [diameter, drill] = (["via_diameter", "via_drill"] as const).map((f) => classRule(rulesOf(live), nameOf(live, net), f));
  if (diameter && drill && drill.value < diameter.value) return { diameter: diameter.value, drill: drill.value, from: `net class ${diameter.name}` };
  const most = (of: number | null) => {
    const v = usual([...existing(live, KIND.via, of)].map((i) => `${live.via(i).diameter} ${live.via(i).drill}`))?.split(" ").map(Number);
    return v ? { diameter: v[0]!, drill: v[1]! } : null;
  };
  const [own, any] = [most(net), most(null)];
  if (own) return { ...own, from: "most used on this net" };
  return any ? { ...any, from: "most used on this board" } : { diameter: KICAD_DEFAULTS.via_diameter, drill: KICAD_DEFAULTS.via_drill, from: "KiCad's default" };
}
