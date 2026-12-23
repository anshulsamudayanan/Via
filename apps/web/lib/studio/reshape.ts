/**
 * Zones and drawings given another shape: a corner or an edge taken hold of, and what is joined to it kept joined.
 *
 * An edge is slid sideways and the edges next to it keep their directions, so a rectangle stays one. The board
 * outline is often made of separate lines and arcs that only meet at their ends. They are treated the same: whatever
 * ends where the moved end is goes along with it.
 */

import type { Point } from "@via/types";

import { uuid } from "@/lib/uuid";

import { type Corner, type GraphicNow, graphicProblem, type Ring, type ZoneNow, zoneProblem } from "./board-objects";
import { round6 } from "./component-state";
import type { Edit } from "./edits";
import type { Drawable, LiveBoard, Own } from "./live-board";
import { type Motion, NO_SNAP } from "./motion";
import { added } from "./new-parts";
import { KIND } from "./scene";
import { pointSegmentDistance } from "./shapes";

/** Ends that are this close to each other, in mm, are one corner. The engine's tolerance for a closed outline. */
const JOINED = 1e-3;
/** Below this angle (its sine) a corner would run away from an edge that is moved a little. */
const FLAT = 0.05;
/** With more corners than this none of them can be told from the next, and the shape is only moved as a whole. */
const MAX_GRIPS = 300;

/** Where a shape can be taken hold of. */
export interface Grip {
  /** `edge`: from corner `k` to the next one. */
  what: "corner" | "edge";
  k: number;
  /** Of a zone: 0 for its outline, 1 for its first cut-out, and so on. */
  ring: number;
  at: Point;
  /** How far the next one is, in mm: close together they would only be in each other's way. */
  room: number;
}

const point = ([x, y]: Corner): Point => ({ x, y });
const between = (a: Corner, b: Corner): Point => ({ x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 });
const far = (a: Corner, b: Corner): number => Math.hypot(a[0] - b[0], a[1] - b[1]);
const at = <T>(ring: readonly T[], k: number): T => ring[(k + ring.length) % ring.length]!;

/** The four corners of a rectangle, which is kept as two opposite ones. */
export const rectCorners = ([[x1, y1], [x2, y2]]: readonly [Corner, Corner]): Corner[] => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];

/** The closed rings of an object that has corners: a zone's outline and cut-outs, a polygon, a rectangle. Null for the others. */
function ringsOf({ kind, now }: Own): readonly Ring[] | null {
  if (kind === "zone") return [now.outline, ...now.holes];
  if (kind === "text") return null;
  return now.shape === "polygon" ? [now.points] : now.shape === "rect" ? [rectCorners(now.points as unknown as [Corner, Corner])] : null;
}

/** Everything that can be taken hold of. */
export function gripsOf(own: Own): Grip[] {
  const { kind, now } = own;
  if (kind === "text" || now.rounded) return [];
  const rings = ringsOf(own);
  if (!rings) {
    const { shape, points } = now as GraphicNow;
    const ends = points.map((p, k): Grip => ({ what: "corner", k, ring: 0, at: point(p), room: far(p, points[k ? k - 1 : 1]!) }));
    return shape === "circle" ? ends.slice(1) : ends;
  }
  if (rings.reduce((n, r) => n + r.length, 0) > MAX_GRIPS) return [];
  // Corners first: where both can be meant, a corner is.
  return [
    ...rings.flatMap((r, ring) => r.map((p, k): Grip => ({ what: "corner", k, ring, at: point(p), room: Math.min(far(p, at(r, k - 1)), far(p, at(r, k + 1))) }))),
    ...rings.flatMap((r, ring) => r.map((p, k): Grip => ({ what: "edge", k, ring, at: between(p, at(r, k + 1)), room: far(p, at(r, k + 1)) / 3 }))),
  ];
}

/** A line taken by itself, to be slid between its neighbours. */
export function lineGrip({ points: [a, b] }: Pick<GraphicNow, "points">, from: Point | null): Grip {
  const [dx, dy] = [b![0] - a![0], b![1] - a![1]];
  const along = from ? Math.min(Math.max(((from.x - a![0]) * dx + (from.y - a![1]) * dy) / (dx * dx + dy * dy), 0), 1) : 0.5;
  return { what: "edge", k: 0, ring: 0, at: { x: a![0] + along * dx, y: a![1] + along * dy }, room: Infinity };
}

type End = "start" | "end";
const endOf = ({ points }: Pick<GraphicNow, "points">, end: End): Corner => (end === "start" ? points[0]! : points.at(-1)!);

/** Lines and arcs of a layer that end at a point, and which of their ends it is. */
export function endsAt(live: LiveBoard, layer: string, [x, y]: Corner, leave: (i: number) => boolean): { i: number; end: End }[] {
  const { scene: s, index } = live;
  const found: { i: number; end: End }[] = [];
  index.each({ minX: x - JOINED, minY: y - JOINED, maxX: x + JOINED, maxY: y + JOINED }, (i) => {
    if (s.kind[i] !== KIND.graphic || s.locked[i] || leave(i)) return;
    const g = live.graphic(i);
    if (g.layer !== layer || (g.shape !== "line" && g.shape !== "arc")) return;
    for (const end of ["start", "end"] as const) if (far(endOf(g, end), [x, y]) <= JOINED) found.push({ i, end });
  });
  return found;
}

/** A line or arc with its ends somewhere else. An arc keeps its form: it is turned and scaled to reach them. */
export function stretched<T extends Pick<GraphicNow, "shape" | "points">>(g: T, start = g.points[0]!, end = g.points.at(-1)!): T {
  if (g.shape !== "arc") return { ...g, points: [start, end] };
  const [a, m, b] = g.points as [Corner, Corner, Corner];
  const [ux, uy, vx, vy] = [b[0] - a[0], b[1] - a[1], end[0] - start[0], end[1] - start[1]];
  const size = ux * ux + uy * uy;
  // (m - a) · (end - start) / (b - a), as complex numbers.
  const [re, im] = size ? [(vx * ux + vy * uy) / size, (vy * ux - vx * uy) / size] : [1, 0];
  const [x, y] = [m[0] - a[0], m[1] - a[1]];
  return { ...g, points: [start, [round6(start[0] + x * re - y * im), round6(start[1] + x * im + y * re)], end] };
}

/**
 * The edge from `a` to `b` moved sideways by as much of `by` as goes across it. The edges that lead there from `p` and
 * `q` keep their directions; without one (null) the end goes straight along. It stops where nothing would be left of
 * the edge or of one next to it.
 */
export function slide(a: Corner, b: Corner, p: Corner | null, q: Corner | null, by: Point): { a: Corner; b: Corner; shift: Point } {
  const length = far(a, b);
  const [ux, uy] = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  const [nx, ny] = [-uy, ux];
  let across = by.x * nx + by.y * ny;
  /** How far an end goes along the edge for each mm that it goes across. */
  const slope = (c: Corner, from: Corner | null) => {
    if (!from) return 0;
    const [dx, dy] = [c[0] - from[0], c[1] - from[1]];
    const aside = dx * nx + dy * ny;
    if (Math.abs(aside) <= FLAT * Math.hypot(dx, dy)) return 0;
    if (across * -aside > 0) across = Math.sign(across) * Math.min(Math.abs(across), Math.abs(aside)); // up to where it comes from
    return (dx * ux + dy * uy) / aside;
  };
  const [s, t] = [slope(a, p), slope(b, q)];
  const growth = (t - s) * Math.sign(across);
  if (growth < 0) across = Math.sign(across) * Math.min(Math.abs(across), length / -growth);
  const moved = (c: Corner, k: number): Corner => [round6(c[0] + across * (nx + k * ux)), round6(c[1] + across * (ny + k * uy))];
  return { a: moved(a, s), b: moved(b, t), shift: { x: across * nx + 0, y: across * ny + 0 } };
}

/** A ring without corners that are at the same place as the one before. */
const tidy = (ring: Ring): Ring => ring.filter((c, k) => far(c, at(ring, k - 1)) > 1e-6);

function withRing({ kind, now }: Own, ring: number, change: (r: Ring) => Ring): Own {
  if (kind === "zone") return { kind, now: ring ? { ...now, holes: now.holes.map((h, i) => (i === ring - 1 ? change(h) : h)) } : { ...now, outline: change(now.outline) } };
  return { kind, now: { ...now, points: change((now as GraphicNow).points) } } as Own;
}

export class Reshape implements Motion {
  shift: Point = { x: 0, y: 0 };
  private readonly own: Exclude<Own, { kind: "text" }>;
  /** For a line or arc: what is joined to its ends, and where those that are lines come from if there is just one. */
  private readonly joins: Record<End, { i: number; end: End }[]> = { start: [], end: [] };
  private readonly from: Record<End, Corner | null> = { start: null, end: null };

  constructor(private readonly live: LiveBoard, private readonly i: number, private readonly grip: Grip, follow: boolean) {
    this.own = live.ownAt(i) as Exclude<Own, { kind: "text" }>;
    const g = this.own.now;
    if (!("shape" in g) || (g.shape !== "line" && g.shape !== "arc") || !follow) return;
    for (const end of ["start", "end"] as const) {
      if (grip.what === "corner" && grip.k !== (end === "start" ? 0 : g.points.length - 1)) continue;
      this.joins[end] = endsAt(live, g.layer, endOf(g, end), (k) => k === i);
      const [only, ...more] = this.joins[end];
      const next = only && !more.length ? live.graphic(only.i) : null;
      if (next?.shape === "line") this.from[end] = endOf(next, only!.end === "start" ? "end" : "start");
    }
  }

  get lead(): Point {
    return { x: this.grip.at.x + this.shift.x, y: this.grip.at.y + this.shift.y };
  }

  moveBy(x: number, y: number, snapped = NO_SNAP): void {
    const { at: p } = this.grip;
    const [gx, gy] = snapped(p.x + x, p.y + y);
    this.shift = { x: gx - p.x, y: gy - p.y };
    if (this.grip.what === "edge") this.shift = this.slid().shift;
  }

  taken(): number[] {
    return [this.i, ...this.followers().keys()];
  }

  /** What is wrong with the shape as it is now, or null. */
  problem(): string | null {
    const { kind, now } = this.now();
    if (kind === "zone") return zoneProblem(now);
    return now.shape === "line" ? null : graphicProblem(now); // a line that is used up goes away
  }

  edits(): Edit[] {
    const { live } = this;
    const put = (i: number, own: Own): Edit[] => {
      const line = own.kind === "graphic" && own.now.shape === "line" ? own.now : null;
      return line && graphicProblem(line) ? [{ kind: "remove_graphic", target: live.target(i), after: {} }] : ownEdits(live, i, own);
    };
    return [...put(this.i, this.now()), ...[...this.followers()].flatMap(([i, now]) => put(i, { kind: "graphic", now: { ...live.graphic(i), ...now } }))];
  }

  rigid(): null {
    return null;
  }

  copper(): Drawable {
    const { live } = this;
    return live.drawable({ own: [this.now(), ...[...this.followers()].map(([i, now]): Own => ({ kind: "graphic", now: { ...live.graphic(i), ...now } }))] });
  }

  places(): (i: number, p: Point) => Point {
    return (_, p) => p; // connections never end on a zone's border or a drawing
  }

  /** The edge that is held, where it is now. */
  private slid(): ReturnType<typeof slide> {
    const { own, grip: { ring, k }, from, shift } = this;
    const rings = ringsOf(own);
    if (!rings) return slide(endOf(own.now as GraphicNow, "start"), endOf(own.now as GraphicNow, "end"), from.start, from.end, shift);
    const r = rings[ring]!;
    return slide(at(r, k), at(r, k + 1), at(r, k - 1), at(r, k + 2), shift);
  }

  private now(): Exclude<Own, { kind: "text" }> {
    const { own, grip: { what, ring, k }, lead } = this;
    const p: Corner = [round6(lead.x), round6(lead.y)];
    const edge = what === "edge" ? this.slid() : null;
    if (own.kind === "graphic") {
      const g = own.now;
      const [a, b] = g.points as [Corner, Corner];
      const as = (points: Ring) => ({ kind: own.kind, now: { ...g, points } });
      switch (g.shape) {
        case "line":
        case "arc":
          if (edge) return as([edge.a, edge.b]);
          if (g.shape === "arc" && k === 1) return as([a, p, g.points[2]!]);
          return { kind: own.kind, now: k ? stretched(g, undefined, p) : stretched(g, p) };
        case "circle":
          return as([a, p]);
        case "rect": {
          const [x, y] = edge ? edge.a : p;
          const [left, top] = [k === 0 || k === 3, k < 2];
          if (edge) return as(k === 0 ? [[a[0], y], b] : k === 1 ? [a, [x, b[1]]] : k === 2 ? [a, [b[0], y]] : [[x, a[1]], b]);
          return as([[left ? x : a[0], top ? y : a[1]], [left ? b[0] : x, top ? b[1] : y]]);
        }
      }
    }
    return withRing(own, ring, (r) => tidy(r.map((c, i) => (edge ? (i === k ? edge.a : i === (k + 1) % r.length ? edge.b : c) : i === k ? p : c)))) as Exclude<Own, { kind: "text" }>;
  }

  /** The lines and arcs that are joined to it, where they are now. */
  private followers(): Map<number, Pick<GraphicNow, "shape" | "points">> {
    const { live, joins } = this;
    const out = new Map<number, Pick<GraphicNow, "shape" | "points">>();
    const { now } = this.now();
    for (const end of ["start", "end"] as const) {
      for (const { i, end: its } of joins[end]) {
        const g = out.get(i) ?? live.graphic(i);
        const p = endOf(now as GraphicNow, end);
        out.set(i, its === "start" ? stretched({ shape: g.shape, points: g.points }, p) : stretched({ shape: g.shape, points: g.points }, undefined, p));
      }
    }
    return out;
  }
}

const equal = (a: unknown, b: unknown): boolean => a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

/** What makes a zone, drawing or text of the board what `own` says: the properties that differ. */
export function ownEdits(live: LiveBoard, i: number, { kind, now }: Own): Edit[] {
  const was = live.ownAt(i)!.now as unknown as Record<string, unknown>;
  const after = Object.fromEntries(Object.entries(now).filter(([k, v]) => !equal(v, was[k])));
  return Object.keys(after).length ? [{ kind: `edit_${kind}`, target: live.target(i), after } as Edit] : [];
}

/** The edge of an object that is nearest to a point, as a grip on it there. Null when it has no edges that could get a corner. */
export function edgeAt(own: Own, { x, y }: Point): Grip | null {
  const { kind, now } = own;
  if (kind === "text" || now.rounded || (kind === "graphic" && now.shape === "rect")) return null; // a rectangle has four corners
  const rings = ringsOf(own) ?? ((now as GraphicNow).shape === "line" ? [(now as GraphicNow).points] : []);
  let best: Grip | null = null;
  let nearest = Infinity;
  rings.forEach((r, ring) => r.forEach((a, k) => {
    const b = at(r, k + 1);
    const d = pointSegmentDistance(x, y, a[0], a[1], b[0], b[1]);
    if (d >= nearest) return;
    nearest = d;
    const size = far(a, b) ** 2;
    const t = size ? Math.min(Math.max(((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / size, 0), 1) : 0;
    best = { what: "edge", ring, k, at: { x: round6(a[0] + t * (b[0] - a[0])), y: round6(a[1] + t * (b[1] - a[1])) }, room: Infinity };
  }));
  return best;
}

/** One corner more at a grip on an edge. A line becomes two. */
export function cornerAdded(live: LiveBoard, i: number, grip: Grip): Edit[] {
  const own = live.ownAt(i)!;
  const p: Corner = [grip.at.x, grip.at.y];
  if (own.kind === "graphic" && own.now.shape === "line") {
    const [a, b] = own.now.points as [Corner, Corner];
    if (far(a, p) <= JOINED || far(p, b) <= JOINED) return [];
    return [{ kind: "edit_graphic", target: live.target(i), after: { points: [a, p] } }, added(uuid(), { kind: "graphic", now: { ...own.now, points: [p, b] } }, live.can)];
  }
  const r = own.kind === "zone" ? [own.now.outline, ...own.now.holes][grip.ring]! : (own.now as GraphicNow).points;
  if (far(at(r, grip.k), p) <= JOINED || far(at(r, grip.k + 1), p) <= JOINED) return [];
  return ownEdits(live, i, withRing(own, grip.ring, (c) => c.toSpliced(grip.k + 1, 0, p)));
}

/** One corner less. Two lines that meet there become one. Null when that isn't possible. */
export function cornerRemoved(live: LiveBoard, i: number, { what, ring, k }: Grip): Edit[] | null {
  const own = live.ownAt(i)!;
  if (what !== "corner" || own.kind === "text") return null;
  if (own.kind === "graphic" && own.now.shape === "line") {
    const end: End = k ? "end" : "start";
    const [other, ...more] = endsAt(live, own.now.layer, endOf(own.now, end), (n) => n === i);
    const next = other && !more.length ? live.graphic(other.i) : null;
    if (next?.shape !== "line") return null;
    const p = endOf(next, other!.end === "start" ? "end" : "start");
    const joined = end === "start" ? stretched(own.now, p) : stretched(own.now, undefined, p);
    return graphicProblem(joined) ? null : [{ kind: "edit_graphic", target: live.target(i), after: { points: joined.points } }, { kind: "remove_graphic", target: live.target(other!.i), after: {} }];
  }
  const now: ZoneNow | GraphicNow = own.now;
  if ("shape" in now && now.shape !== "polygon") return null;
  const r = "shape" in now ? now.points : [now.outline, ...now.holes][ring]!;
  if (r.length <= 3) return null;
  return ownEdits(live, i, withRing(own, ring, (c) => c.toSpliced(k, 1)));
}
