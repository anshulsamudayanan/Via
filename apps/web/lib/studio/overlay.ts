/**
 * What Studio draws on top of the board: the selection on one canvas, and what follows the pointer (hover,
 * marquee, crosshair) on another, so moving the pointer never repaints the board or a large selection.
 */

import type { Bounds } from "@/lib/pcb/geometry";
import { type Theme, VIEWER_COLORS } from "@/lib/pcb/palette";
import { drawLayers, type LayerOptions } from "@/lib/pcb/renderer";
import type { Viewport } from "@/lib/pcb/viewport";

import type { Carry } from "./carry";
import { drawText } from "./labels";
import { KIND, SHAPE, type Scene } from "./scene";

/** Shapes of a group of objects, traced once and replayed every frame. */
interface GroupPaths {
  fills: Path2D;
  strokes: Map<number, Path2D>;
  boxes: Path2D;
  /** Shortest side of any object's bounding box, in mm. */
  narrowest: number;
}

export function traceObjects(s: Scene, items: readonly number[]): GroupPaths {
  const fills = new Path2D();
  const boxes = new Path2D();
  const strokes = new Map<number, Path2D>();
  const stroke = (width: number) => {
    let p = strokes.get(width);
    if (!p) strokes.set(width, (p = new Path2D()));
    return p;
  };
  const g = s.geom;
  const b = s.bounds;
  let narrowest = Infinity;
  for (const i of items) {
    narrowest = Math.min(narrowest, b[4 * i + 2]! - b[4 * i]!, b[4 * i + 3]! - b[4 * i + 1]!);
    const a = s.geomStart[i]!;
    const z = s.geomStart[i + 1]!;
    switch (s.shape[i]) {
      case SHAPE.capsule: {
        const p = stroke(2 * g[a + 4]!);
        p.moveTo(g[a]!, g[a + 1]!);
        p.lineTo(g[a + 2]!, g[a + 3]!);
        break;
      }
      case SHAPE.disc:
        fills.moveTo(g[a]! + g[a + 2]!, g[a + 1]!);
        fills.arc(g[a]!, g[a + 1]!, g[a + 2]!, 0, Math.PI * 2);
        break;
      case SHAPE.ring: {
        const p = stroke(2 * g[a + 3]!);
        p.moveTo(g[a]! + g[a + 2]!, g[a + 1]!);
        p.arc(g[a]!, g[a + 1]!, g[a + 2]!, 0, Math.PI * 2);
        break;
      }
      case SHAPE.polyline: {
        const p = stroke(2 * g[a]!);
        p.moveTo(g[a + 1]!, g[a + 2]!);
        for (let k = a + 3; k < z; k += 2) p.lineTo(g[k]!, g[k + 1]!);
        break;
      }
      case SHAPE.box:
        boxes.moveTo(g[a]!, g[a + 1]!);
        boxes.lineTo(g[a + 2]!, g[a + 1]!);
        boxes.lineTo(g[a + 2]!, g[a + 3]!);
        boxes.lineTo(g[a]!, g[a + 3]!);
        boxes.closePath();
        break;
      default:
        fills.moveTo(g[a]!, g[a + 1]!);
        for (let k = a + 2; k < z; k += 2) fills.lineTo(g[k]!, g[k + 1]!);
        fills.closePath();
    }
  }
  return { fills, strokes, boxes, narrowest };
}

const cache = new WeakMap<readonly number[], GroupPaths>();
/** Callers keep the same array while the group is unchanged, so the array identifies the group. */
function pathsOf(s: Scene, items: readonly number[]): GroupPaths {
  let p = cache.get(items);
  if (!p) cache.set(items, (p = traceObjects(s, items)));
  return p;
}

interface Frame {
  viewport: Viewport;
  dpr: number;
  theme: Theme;
}

export interface PointerState extends Frame {
  hover: number | null;
  marquee: { box: Bounds; enclosed: boolean } | null;
  /** Snapped cursor position in mm. */
  crosshair: readonly [number, number] | null;
}

/** Clears the canvas and switches it to board millimetres. Returns the size of one screen pixel in mm. */
function begin(ctx: CanvasRenderingContext2D, { viewport: vp, dpr }: Frame, keep = false): number {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (!keep) ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);
  return 1 / vp.scale;
}

/** Fills a group in one colour. The context must already be in board millimetres; `px` is one screen pixel. */
function solid(ctx: CanvasRenderingContext2D, p: GroupPaths, color: string, alpha: number, px: number): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  for (const [width, path] of p.strokes) {
    ctx.lineWidth = Math.max(width, 1.5 * px);
    ctx.stroke(path);
  }
  ctx.fill(p.fills, "nonzero");
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1.5 * px;
  ctx.stroke(p.fills);
  ctx.stroke(p.boxes);
}

/** A highlighted net, painted into the board itself (over the copper, under the labels). */
export function drawNet(ctx: CanvasRenderingContext2D, s: Scene, items: readonly number[], vp: Viewport, dpr: number, theme: Theme): void {
  if (!items.length) return;
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);
  solid(ctx, pathsOf(s, items), VIEWER_COLORS[theme].highlight, 0.85, 1 / vp.scale);
}

/** Pads narrower than this on screen would vanish under an outline. */
const MIN_OUTLINED_PX = 6;

/** `pads`: the selected components' pads, outlined (or tinted when tiny) so the part reads as selected. */
export function drawSelection(ctx: CanvasRenderingContext2D, s: Scene, items: readonly number[], pads: readonly number[], frame: Frame): void {
  const px = begin(ctx, frame);
  if (!items.length) return;
  const colors = VIEWER_COLORS[frame.theme];
  // Translucent, so the copper and its labels stay readable underneath.
  solid(ctx, pathsOf(s, items), colors.selection, 0.5, px);
  ctx.fillStyle = colors.selectionFill;
  ctx.fill(pathsOf(s, items).boxes);
  if (!pads.length) return;
  const { fills, narrowest } = pathsOf(s, pads);
  if (narrowest >= MIN_OUTLINED_PX * px) {
    ctx.strokeStyle = colors.selection;
    ctx.lineWidth = 1.25 * px;
    ctx.stroke(fills);
  } else {
    ctx.fillStyle = colors.selection;
    ctx.globalAlpha = 0.4;
    ctx.fill(fills, "nonzero");
    ctx.globalAlpha = 1;
  }
}

/** Parts being carried, as they will look on the board, with the tracks that follow them. */
export function drawCarried(ctx: CanvasRenderingContext2D, move: Carry, frame: Frame, options: LayerOptions): void {
  const px = begin(ctx, frame);
  const colors = VIEWER_COLORS[frame.theme];
  const copper = move.copper();
  if (copper) drawLayers(ctx, copper, options);
  const { drawing, boxes } = move.parts();
  ctx.translate(move.shift.x, move.shift.y);
  drawLayers(ctx, drawing, options);
  ctx.strokeStyle = colors.selection;
  ctx.fillStyle = colors.selectionFill;
  ctx.lineWidth = 1.5 * px;
  for (const { bbox: b } of boxes) {
    ctx.fillRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
    ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
  }
  const { scale, tx, ty } = frame.viewport;
  drawText(ctx, frame, (text) => {
    for (const { bbox: b, source } of boxes) {
      const size = Math.max(b.maxX - b.minX, b.maxY - b.minY) * scale;
      text(source.reference, ((b.minX + b.maxX) / 2 + move.shift.x) * scale + tx, ((b.minY + b.maxY) / 2 + move.shift.y) * scale + ty, Math.round(Math.min(Math.max(size * 0.18, 10), 16)));
    }
  });
}

/** `keep`: draws over what is on the canvas already. */
export function drawPointer(ctx: CanvasRenderingContext2D, s: Scene, o: PointerState, keep = false): void {
  const px = begin(ctx, o, keep);
  const colors = VIEWER_COLORS[o.theme];
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (o.hover !== null) {
    const isComponent = s.kind[o.hover] === KIND.component;
    const p = traceObjects(s, [o.hover]);
    ctx.strokeStyle = colors.crosshair;
    ctx.fillStyle = colors.crosshair;
    ctx.globalAlpha = isComponent ? 0.9 : 0.4;
    for (const [width, path] of p.strokes) {
      ctx.lineWidth = Math.max(width, 2 * px);
      ctx.stroke(path);
    }
    ctx.fill(p.fills, "nonzero");
    ctx.lineWidth = px;
    ctx.stroke(p.boxes);
    ctx.globalAlpha = 1;
  }

  if (o.marquee) {
    const { box, enclosed } = o.marquee;
    ctx.strokeStyle = colors.selection;
    ctx.fillStyle = colors.selectionFill;
    ctx.lineWidth = px;
    // Solid outline: only what is inside. Dashed: everything it touches.
    ctx.setLineDash(enclosed ? [] : [5 * px, 3 * px]);
    ctx.fillRect(box.minX, box.minY, box.maxX - box.minX, box.maxY - box.minY);
    ctx.strokeRect(box.minX, box.minY, box.maxX - box.minX, box.maxY - box.minY);
    ctx.setLineDash([]);
  }
  if (o.crosshair) {
    const [x, y] = o.crosshair;
    const r = 7 * px;
    ctx.strokeStyle = colors.crosshair;
    ctx.lineWidth = px;
    ctx.beginPath();
    ctx.moveTo(x - r, y);
    ctx.lineTo(x + r, y);
    ctx.moveTo(x, y - r);
    ctx.lineTo(x, y + r);
    ctx.stroke();
  }
}
