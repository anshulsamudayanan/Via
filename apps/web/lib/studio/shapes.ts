/**
 * Exact shapes: what touches what, and how far things are apart.
 *
 * A shape is a line and how far copper reaches around it, as in via_pcb/analysis/shapes.py. That is exact for
 * tracks, vias, and round, oval, rectangular, rounded and octagonal pads; arcs are cut into straight pieces that stray by 2 µm at
 * most. Trapezoid, chamfered and custom pads count as their bounding rectangle, which is all VIA reads of them.
 */

import type { Pad } from "@via/types";

import { type Bounds, emptyBounds, extendFlat, octagonPolygon, rotate, type Vec } from "@/lib/pcb/geometry";

export interface Shape {
  /** x and y of each of its points. A round pad is a line without length. */
  line: ArrayLike<number>;
  /** How far copper reaches from the line. */
  reach: number;
  /** The line is closed, and what is inside is copper too. */
  filled: boolean;
}

/** One nanometre, KiCad's unit: shapes that share an edge touch, a circle that only grazes one doesn't. */
const NM = 1e-6;

export const segment = (x1: number, y1: number, x2: number, y2: number, reach: number): Shape => ({ line: [x1, y1, x2, y2], reach, filled: false });
export const disc = (x: number, y: number, reach: number): Shape => segment(x, y, x, y, reach);

/**
 * Every pad VIA knows exactly is a rectangle with its corners rounded (by nothing, by half its width, or in between),
 * or an octagon.
 */
export function padShape(p: Pad): Shape {
  // KiCad's drill offset moves the copper, along the pad's own axes; the hole stays at the pad's position.
  const [dx, dy] = rotate([p.drill?.offset?.x ?? 0, p.drill?.offset?.y ?? 0], p.rotation);
  const w = p.size.x;
  if (p.shape === "octagon") {
    const line = octagonPolygon(p.position.x + dx, p.position.y + dy, w, p.rotation);
    return { line: [...line, line[0]!, line[1]!], reach: 0, filled: true };
  }
  const h = p.shape === "circle" ? w : p.size.y;
  const ratio = p.shape === "circle" || p.shape === "oval" ? 0.5 : p.shape === "roundrect" ? Math.min(Math.max(p.roundrect_ratio ?? 0, 0), 0.5) : 0;
  const reach = ratio * Math.min(w, h);
  const [x, y] = [w / 2 - reach, h / 2 - reach].map((v) => (v > 1e-9 ? v : 0)) as [number, number];
  const corners: Vec[] = x && y ? [[-x, -y], [x, -y], [x, y], [-x, y], [-x, -y]] : [[-x, -y], [x, y]];
  const line = corners.flatMap((c) => {
    const [cx, cy] = rotate(c, p.rotation);
    return [p.position.x + dx + cx, p.position.y + dy + cy];
  });
  return { line, reach, filled: corners.length > 2 };
}

export function boundsOf({ line, reach }: Pick<Shape, "line" | "reach">): Bounds {
  const b = emptyBounds();
  extendFlat(b, line, reach);
  return b;
}

export const overlap = (a: Bounds, b: Bounds): boolean => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

// ------------------------------------------------------------------ distances

export function pointSegmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.min(Math.max(((px - x1) * dx + (py - y1) * dy) / len2, 0), 1) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Which side of the line from p to q the point r is on. */
const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number => (qx - px) * (ry - py) - (qy - py) * (rx - px);

/** Distance between the piece of line `a` that starts at place k and that of `b` at l; 0 where they cross. */
function segmentDistance(a: ArrayLike<number>, k: number, b: ArrayLike<number>, l: number): number {
  const ax = a[k]!, ay = a[k + 1]!, bx = a[k + 2]!, by = a[k + 3]!;
  const cx = b[l]!, cy = b[l + 1]!, dx = b[l + 2]!, dy = b[l + 3]!;
  if (side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 && side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0) return 0;
  return Math.min(
    pointSegmentDistance(ax, ay, cx, cy, dx, dy), pointSegmentDistance(bx, by, cx, cy, dx, dy),
    pointSegmentDistance(cx, cy, ax, ay, bx, by), pointSegmentDistance(dx, dy, ax, ay, bx, by),
  );
}

/** Whether a line from this point to the right crosses the edge from the corner at place k to the next. */
function crosses(p: ArrayLike<number>, k: number, x: number, y: number): boolean {
  const y1 = p[k + 1]!, y2 = p[k + 3]!;
  return y1 > y !== y2 > y && x < ((p[k + 2]! - p[k]!) * (y - y1)) / (y2 - y1) + p[k]!;
}

/** Whether a point is inside a closed line. */
export function inside(line: ArrayLike<number>, x: number, y: number): boolean {
  let odd = false;
  for (let k = 0; k + 3 < line.length; k += 2) if (crosses(line, k, x, y)) odd = !odd;
  return odd;
}

/** Distance between the lines of two shapes; 0 when one is inside the other. Stops looking once it is less than `enough`. */
function lineDistance(a: Shape, b: Shape, enough: number): number {
  if ((a.filled && inside(a.line, b.line[0]!, b.line[1]!)) || (b.filled && inside(b.line, a.line[0]!, a.line[1]!))) return 0;
  let d = Infinity;
  for (let k = 0; k + 3 < a.line.length; k += 2) {
    for (let l = 0; l + 3 < b.line.length; l += 2) {
      d = Math.min(d, segmentDistance(a.line, k, b.line, l));
      if (d < enough || !d) return d;
    }
  }
  return d;
}

/** Space between two shapes, in mm. Negative where they overlap. */
export const gap = (a: Shape, b: Shape): number => lineDistance(a, b, 0) - a.reach - b.reach;

/** Closer than both reach, or one line on the other. As in via_pcb/analysis/connectivity.py. */
const meet = (distance: number, reach: number): boolean => distance < reach || distance <= NM;

/** Whether two shapes are one piece of copper, if they are on one layer. */
export function touch(a: Shape, b: Shape): boolean {
  const reach = a.reach + b.reach;
  return meet(lineDistance(a, b, reach), reach);
}

// ------------------------------------------------------------------ pours

const STRIP = 0.5;

/** A closed line with thousands of corners, its edges sorted into strips so that a question looks at a few of them only. */
export class Area {
  readonly box: Bounds;
  private readonly first: number;
  private readonly start: Uint32Array;
  /** Edges strip by strip, each as the place of its first corner. */
  private readonly edges: Uint32Array;

  constructor(
    /** x and y of each corner, the first one again at the end. */
    readonly corners: Float64Array,
    readonly reach: number,
  ) {
    this.box = boundsOf({ line: corners, reach });
    const strip = (k: number) => Math.floor(corners[k + 1]! / STRIP);
    let first = Infinity;
    let last = -Infinity;
    for (let k = 0; k < corners.length; k += 2) {
      first = Math.min(first, strip(k));
      last = Math.max(last, strip(k));
    }
    this.first = first;
    this.start = new Uint32Array(last - first + 2);
    const each = (visit: (s: number, k: number) => void) => {
      for (let k = 0; k + 3 < corners.length; k += 2) {
        const a = strip(k) - first;
        const b = strip(k + 2) - first;
        for (let s = Math.min(a, b); s <= Math.max(a, b); s++) visit(s, k);
      }
    };
    each((s) => this.start[s + 1]!++);
    for (let s = 1; s < this.start.length; s++) this.start[s]! += this.start[s - 1]!;
    this.edges = new Uint32Array(this.start.at(-1)!);
    const next = this.start.slice();
    each((s, k) => (this.edges[next[s]!++] = k));
  }

  contains(x: number, y: number): boolean {
    const { corners, start, edges } = this;
    const s = Math.floor(y / STRIP) - this.first;
    let odd = false;
    if (s >= 0 && s < start.length - 1) for (let e = start[s]!; e < start[s + 1]!; e++) if (crosses(corners, edges[e]!, x, y)) odd = !odd;
    return odd;
  }

  touches(shape: Shape): boolean {
    const { line } = shape;
    const { corners, reach, start, edges, first } = this;
    const box = boundsOf(shape);
    if (!overlap(box, this.box)) return false;
    for (let k = 0; k + 1 < line.length; k += 2) if (this.contains(line[k]!, line[k + 1]!)) return true;
    if (shape.filled && inside(line, corners[0]!, corners[1]!)) return true;
    const from = Math.max(Math.floor((box.minY - reach) / STRIP) - first, 0);
    const to = Math.min(Math.floor((box.maxY + reach) / STRIP) - first, start.length - 2);
    for (let s = from; s <= to; s++) {
      for (let e = start[s]!; e < start[s + 1]!; e++) {
        const k = edges[e]!;
        const x1 = corners[k]!, x2 = corners[k + 2]!;
        if (Math.min(x1, x2) - reach > box.maxX || Math.max(x1, x2) + reach < box.minX) continue;
        for (let l = 0; l + 3 < line.length; l += 2) if (meet(segmentDistance(corners, k, line, l), reach + shape.reach)) return true;
      }
    }
    return false;
  }

  /** Whether a corner of one lies in the other, which is how KiCad joins two pours. */
  meets(other: Area): boolean {
    const cornerIn = (a: Area, b: Area) => {
      for (let k = 0; k < a.corners.length; k += 2) if (b.contains(a.corners[k]!, a.corners[k + 1]!)) return true;
      return false;
    };
    return overlap(this.box, other.box) && (cornerIn(this, other) || cornerIn(other, this));
  }
}
