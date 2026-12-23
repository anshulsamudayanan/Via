/**
 * The board outline, put together from the drawings on Edge.Cuts. The same as `board_outline` in via_pcb/outline.py,
 * which makes it of the file and after every edit.
 */

import type { Graphic } from "@via/types";

import { arcPolyline, type Bounds, emptyBounds, extend, isEmpty } from "@/lib/pcb/geometry";

import { type Corner, ringArea } from "./board-objects";

export interface Outline {
  closed: boolean;
  /** Where it is open: both ends of every row of lines that doesn't close. */
  gaps: Corner[];
  /** The largest ring without the others, which are cut-outs. In mm²; null when the outline isn't closed. */
  area: number | null;
  bounds: Bounds | null;
}

/** Ends this close to each other meet, in mm. */
const TOLERANCE = 1e-3;
const SAMPLES = 36;
const meet = (a: Corner, b: Corner) => Math.abs(a[0] - b[0]) <= TOLERANCE && Math.abs(a[1] - b[1]) <= TOLERANCE;
const round = (v: number) => Math.round(v * 1e6) / 1e6;

/** A drawing as a row of points, and whether that is a ring. */
function edge(kind: Graphic["kind"], p: readonly Corner[]): { points: Corner[]; ring: boolean } {
  const [a, b] = [p[0]!, p[1]!];
  switch (kind) {
    case "arc": {
      const flat = arcPolyline(a, b, p[2]!, (2 * Math.PI) / SAMPLES);
      return { points: Array.from({ length: flat.length / 2 }, (_, i) => [flat[2 * i]!, flat[2 * i + 1]!]), ring: false };
    }
    case "circle": {
      const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return { points: Array.from({ length: SAMPLES }, (_, i) => [a[0] + r * Math.cos((2 * Math.PI * i) / SAMPLES), a[1] + r * Math.sin((2 * Math.PI * i) / SAMPLES)]), ring: true };
    }
    case "rect":
      return { points: [a, [b[0], a[1]], b, [a[0], b[1]]], ring: true };
    default:
      return { points: [...p], ring: kind === "polygon" };
  }
}

export function boardOutline(drawings: readonly { kind: Graphic["kind"]; points: readonly Corner[] }[]): Outline {
  const edges = drawings.filter((g) => g.points.length > 1).map((g) => edge(g.kind, g.points));
  const bounds = emptyBounds();
  for (const e of edges) for (const [x, y] of e.points) extend(bounds, x, y);
  const rings = edges.filter((e) => e.ring).map((e) => e.points);
  const open = edges.filter((e) => !e.ring).map((e) => e.points);
  const gaps: Corner[] = [];
  while (open.length) {
    let chain = open.pop()!;
    while (!meet(chain[0]!, chain.at(-1)!)) {
      const [first, last] = [chain[0]!, chain.at(-1)!];
      const next = open.findIndex((e) => [first, last].some((end) => meet(end, e[0]!) || meet(end, e.at(-1)!)));
      if (next < 0) break;
      const [e] = open.splice(next, 1) as [Corner[]];
      if (meet(last, e[0]!)) chain = [...chain, ...e.slice(1)];
      else if (meet(last, e.at(-1)!)) chain = [...chain, ...e.slice(0, -1).reverse()];
      else if (meet(first, e.at(-1)!)) chain = [...e.slice(0, -1), ...chain];
      else chain = [...e.slice(1).reverse(), ...chain];
    }
    if (chain.length > 2 && meet(chain[0]!, chain.at(-1)!)) rings.push(chain.slice(0, -1));
    else gaps.push(chain[0]!, chain.at(-1)!);
  }
  const closed = rings.length > 0 && gaps.length === 0;
  const areas = rings.map(ringArea);
  const area = closed ? round(Math.max(0, 2 * Math.max(...areas) - areas.reduce((sum, a) => sum + a, 0))) : null;
  const { minX, minY, maxX, maxY } = bounds;
  return { closed, gaps, area, bounds: isEmpty(bounds) ? null : { minX: round(minX), minY: round(minY), maxX: round(maxX), maxY: round(maxY) } };
}
