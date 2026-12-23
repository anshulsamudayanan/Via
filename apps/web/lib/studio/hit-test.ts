/** Exact picking and box selection on the scene's real shapes (not their bounding boxes). */

import type { Bounds } from "@/lib/pcb/geometry";

import { KIND, SHAPE, type Scene } from "./scene";
import { pointSegmentDistance } from "./shapes";
import type { SpatialIndex } from "./spatial-index";

/** Even-odd test against the flat polygon g[from .. to). */
function insidePolygon(g: Float64Array, from: number, to: number, x: number, y: number): boolean {
  let inside = false;
  for (let i = from, j = to - 2; i < to; j = i, i += 2) {
    const yi = g[i + 1]!;
    const yj = g[j + 1]!;
    if (yi > y !== yj > y && x < ((g[j]! - g[i]!) * (y - yi)) / (yj - yi) + g[i]!) inside = !inside;
  }
  return inside;
}

/** Distance in mm from a point to an object's shape; 0 on or inside it. */
export function distanceTo(s: Scene, i: number, x: number, y: number): number {
  const g = s.geom;
  const a = s.geomStart[i]!;
  const z = s.geomStart[i + 1]!;
  switch (s.shape[i]) {
    case SHAPE.capsule:
      return Math.max(0, pointSegmentDistance(x, y, g[a]!, g[a + 1]!, g[a + 2]!, g[a + 3]!) - g[a + 4]!);
    case SHAPE.disc:
      return Math.max(0, Math.hypot(x - g[a]!, y - g[a + 1]!) - g[a + 2]!);
    case SHAPE.ring:
      return Math.max(0, Math.abs(Math.hypot(x - g[a]!, y - g[a + 1]!) - g[a + 2]!) - g[a + 3]!);
    case SHAPE.box:
      return Math.hypot(Math.max(g[a]! - x, 0, x - g[a + 2]!), Math.max(g[a + 1]! - y, 0, y - g[a + 3]!));
    case SHAPE.area:
    case SHAPE.polyline: {
      if (s.shape[i] === SHAPE.area && insidePolygon(g, a + 1, z, x, y)) return 0;
      let d = Infinity;
      for (let k = a + 1; k + 3 < z; k += 2) d = Math.min(d, pointSegmentDistance(x, y, g[k]!, g[k + 1]!, g[k + 2]!, g[k + 3]!));
      return Math.max(0, d - g[a]!);
    }
    case SHAPE.outline: {
      let d = Infinity;
      for (let k = a; k < z; k += 4) d = Math.min(d, pointSegmentDistance(x, y, g[k]!, g[k + 1]!, g[k + 2]!, g[k + 3]!));
      return d;
    }
    default: {
      if (insidePolygon(g, a, z, x, y)) return 0;
      let d = Infinity;
      for (let k = a, j = z - 2; k < z; j = k, k += 2) d = Math.min(d, pointSegmentDistance(x, y, g[j]!, g[j + 1]!, g[k]!, g[k + 1]!));
      return d;
    }
  }
}

/** Distance between a segment and a filled rectangle; 0 when they touch. */
function segmentRectDistance(x1: number, y1: number, x2: number, y2: number, r: Bounds): number {
  // Clip the segment to the rectangle (Liang-Barsky): anything left means they intersect.
  let t0 = 0;
  let t1 = 1;
  let hit = true;
  for (const [p, q] of [[x1 - x2, x1 - r.minX], [x2 - x1, r.maxX - x1], [y1 - y2, y1 - r.minY], [y2 - y1, r.maxY - y1]] as const) {
    if (p === 0) {
      if (q < 0) hit = false;
    } else if (p < 0) t0 = Math.max(t0, q / p);
    else t1 = Math.min(t1, q / p);
  }
  if (hit && t0 <= t1) return 0;
  const toRect = (x: number, y: number) => Math.hypot(Math.max(r.minX - x, 0, x - r.maxX), Math.max(r.minY - y, 0, y - r.maxY));
  return Math.min(
    toRect(x1, y1),
    toRect(x2, y2),
    pointSegmentDistance(r.minX, r.minY, x1, y1, x2, y2),
    pointSegmentDistance(r.maxX, r.minY, x1, y1, x2, y2),
    pointSegmentDistance(r.maxX, r.maxY, x1, y1, x2, y2),
    pointSegmentDistance(r.minX, r.maxY, x1, y1, x2, y2),
  );
}

/** Whether an object's shape touches a rectangle. */
export function touchesRect(s: Scene, i: number, r: Bounds): boolean {
  const g = s.geom;
  const a = s.geomStart[i]!;
  const z = s.geomStart[i + 1]!;
  switch (s.shape[i]) {
    case SHAPE.capsule:
      return segmentRectDistance(g[a]!, g[a + 1]!, g[a + 2]!, g[a + 3]!, r) <= g[a + 4]!;
    case SHAPE.disc:
      return Math.hypot(Math.max(r.minX - g[a]!, 0, g[a]! - r.maxX), Math.max(r.minY - g[a + 1]!, 0, g[a + 1]! - r.maxY)) <= g[a + 2]!;
    case SHAPE.ring: {
      const [cx, cy, radius, half] = [g[a]!, g[a + 1]!, g[a + 2]!, g[a + 3]!];
      const near = Math.hypot(Math.max(r.minX - cx, 0, cx - r.maxX), Math.max(r.minY - cy, 0, cy - r.maxY));
      const far = Math.hypot(Math.max(cx - r.minX, r.maxX - cx), Math.max(cy - r.minY, r.maxY - cy));
      return near <= radius + half && far >= radius - half;
    }
    case SHAPE.box:
      return g[a]! <= r.maxX && g[a + 2]! >= r.minX && g[a + 1]! <= r.maxY && g[a + 3]! >= r.minY;
    case SHAPE.area:
    case SHAPE.polyline:
      for (let k = a + 1; k + 3 < z; k += 2) if (segmentRectDistance(g[k]!, g[k + 1]!, g[k + 2]!, g[k + 3]!, r) <= g[a]!) return true;
      return s.shape[i] === SHAPE.area && insidePolygon(g, a + 1, z, r.minX, r.minY);
    case SHAPE.outline:
      for (let k = a; k < z; k += 4) if (segmentRectDistance(g[k]!, g[k + 1]!, g[k + 2]!, g[k + 3]!, r) === 0) return true;
      return false;
    default:
      for (let k = a, j = z - 2; k < z; j = k, k += 2) if (segmentRectDistance(g[j]!, g[j + 1]!, g[k]!, g[k + 1]!, r) === 0) return true;
      return insidePolygon(g, a, z, r.minX, r.minY); // the rectangle may sit entirely inside
  }
}

/** Which objects may be picked right now (visible and allowed by the selection filter). */
export type Pickable = (i: number) => boolean;

/**
 * Objects at a point, best first: by kind (KIND order), then those on the active layer, then the
 * smaller one. `tolerance` (mm) is what makes thin tracks clickable when zoomed out; an exact hit
 * always beats a near miss of the same kind.
 */
export function objectsAt(
  s: Scene,
  index: SpatialIndex,
  x: number,
  y: number,
  tolerance: number,
  pickable: Pickable,
  onActiveLayer: Pickable = () => false,
): number[] {
  const found: { i: number; near: number; active: number; area: number }[] = [];
  index.each({ minX: x - tolerance, minY: y - tolerance, maxX: x + tolerance, maxY: y + tolerance }, (i) => {
    if (!pickable(i)) return;
    const d = distanceTo(s, i, x, y);
    // A component's box is a target in itself; widening it would steal clicks meant for the empty board.
    if (d > (s.kind[i] === KIND.component ? 0 : tolerance)) return;
    const b = s.bounds;
    found.push({
      i,
      near: d > 0 ? 1 : 0,
      active: onActiveLayer(i) ? 0 : 1,
      area: (b[4 * i + 2]! - b[4 * i]!) * (b[4 * i + 3]! - b[4 * i + 1]!),
    });
  });
  found.sort((p, q) => s.kind[p.i]! - s.kind[q.i]! || p.near - q.near || p.active - q.active || p.area - q.area || p.i - q.i);
  return found.map((f) => f.i);
}

/**
 * Box selection. `enclosed`: fully inside; otherwise anything the box touches. Pads are left out while
 * their component can be selected, so a box around a part selects the part.
 */
export function objectsIn(s: Scene, index: SpatialIndex, box: Bounds, enclosed: boolean, pickable: Pickable): number[] {
  const out: number[] = [];
  index.each(box, (i) => {
    if (!pickable(i)) return;
    if (s.kind[i] === KIND.pad && pickable(s.parent[i]!)) return;
    const b = s.bounds;
    const inside = b[4 * i]! >= box.minX && b[4 * i + 1]! >= box.minY && b[4 * i + 2]! <= box.maxX && b[4 * i + 3]! <= box.maxY;
    if (inside || (!enclosed && touchesRect(s, i, box))) out.push(i);
  });
  return out.sort((p, q) => p - q);
}
