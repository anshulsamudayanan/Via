/**
 * Uniform grid over the scene's bounding boxes.
 *
 * Board objects are small and evenly spread, so a grid finds candidates as fast as a tree and is a
 * linear pass to rebuild after an edit. Objects that would fill many cells (zones, the board outline,
 * long diagonals) go in a separate list that every query scans.
 */

import type { Bounds } from "@/lib/pcb/geometry";

import { exists, type Scene } from "./scene";

const MAX_CELLS_PER_OBJECT = 64;
const TARGET_PER_CELL = 2;
const MAX_CELLS = 1 << 20;

export class SpatialIndex {
  /** Bounding box of every object, or null for an empty board. */
  readonly extent: Bounds | null = null;
  private readonly minX: number = 0;
  private readonly minY: number = 0;
  private readonly cell: number = 1;
  private readonly cols: number = 1;
  private readonly rows: number = 1;
  private readonly start: Uint32Array;
  private readonly items: Uint32Array;
  private readonly large: number[] = [];
  /** Query number that last reported an object, so one spanning several cells is reported once. */
  private readonly seen: Uint32Array;
  private query = 0;

  constructor(private readonly scene: Scene) {
    const { count, bounds } = scene;
    this.seen = new Uint32Array(count);
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count; i++) {
      minX = Math.min(minX, bounds[4 * i]!);
      minY = Math.min(minY, bounds[4 * i + 1]!);
      maxX = Math.max(maxX, bounds[4 * i + 2]!);
      maxY = Math.max(maxY, bounds[4 * i + 3]!);
    }
    if (minX <= maxX) {
      this.extent = { minX, minY, maxX, maxY };
      const w = Math.max(maxX - minX, 1e-3);
      const h = Math.max(maxY - minY, 1e-3);
      const cells = Math.min(Math.max(count / TARGET_PER_CELL, 1), MAX_CELLS);
      this.minX = minX;
      this.minY = minY;
      // The second term keeps a very long, thin extent from exceeding the cell budget.
      this.cell = Math.max(Math.sqrt((w * h) / cells), Math.max(w, h) / MAX_CELLS);
      this.cols = Math.floor(w / this.cell) + 1;
      this.rows = Math.floor(h / this.cell) + 1;
    }
    // Two passes: count per cell, then fill.
    this.start = new Uint32Array(this.cols * this.rows + 1);
    for (let i = 0; i < count; i++) {
      if (!exists(scene, i)) continue;
      const r = this.range(bounds[4 * i]!, bounds[4 * i + 1]!, bounds[4 * i + 2]!, bounds[4 * i + 3]!);
      if ((r.c1 - r.c0 + 1) * (r.r1 - r.r0 + 1) > MAX_CELLS_PER_OBJECT) this.large.push(i);
      else for (let y = r.r0; y <= r.r1; y++) for (let x = r.c0; x <= r.c1; x++) this.start[y * this.cols + x + 1]!++;
    }
    for (let c = 0; c < this.cols * this.rows; c++) this.start[c + 1]! += this.start[c]!;
    this.items = new Uint32Array(this.start[this.cols * this.rows]!);
    const next = this.start.slice();
    const large = new Set(this.large);
    for (let i = 0; i < count; i++) {
      if (large.has(i) || !exists(scene, i)) continue;
      const r = this.range(bounds[4 * i]!, bounds[4 * i + 1]!, bounds[4 * i + 2]!, bounds[4 * i + 3]!);
      for (let y = r.r0; y <= r.r1; y++) for (let x = r.c0; x <= r.c1; x++) this.items[next[y * this.cols + x]!++] = i;
    }
  }

  private range(minX: number, minY: number, maxX: number, maxY: number) {
    const clamp = (v: number, n: number) => Math.min(Math.max(Math.floor(v), 0), n - 1);
    return {
      c0: clamp((minX - this.minX) / this.cell, this.cols),
      c1: clamp((maxX - this.minX) / this.cell, this.cols),
      r0: clamp((minY - this.minY) / this.cell, this.rows),
      r1: clamp((maxY - this.minY) / this.cell, this.rows),
    };
  }

  /** Visit each object whose bounding box overlaps `box`, once. */
  each(box: Bounds, visit: (i: number) => void): void {
    const b = this.scene.bounds;
    const q = ++this.query;
    const test = (i: number) => {
      if (this.seen[i] === q) return;
      this.seen[i] = q;
      if (b[4 * i]! <= box.maxX && b[4 * i + 2]! >= box.minX && b[4 * i + 1]! <= box.maxY && b[4 * i + 3]! >= box.minY) visit(i);
    };
    for (const i of this.large) test(i);
    if (!this.items.length) return;
    const r = this.range(box.minX, box.minY, box.maxX, box.maxY);
    for (let y = r.r0; y <= r.r1; y++) {
      for (let c = y * this.cols + r.c0; c <= y * this.cols + r.c1; c++) {
        for (let k = this.start[c]!; k < this.start[c + 1]!; k++) test(this.items[k]!);
      }
    }
  }
}
