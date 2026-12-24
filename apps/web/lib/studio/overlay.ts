/**
 * What Studio draws on top of the board: the selection on one canvas, and what follows the pointer (hover,
 * marquee, crosshair, what is carried or routed) on another, so moving the pointer never repaints the board or a
 * large selection.
 */

import type { Point } from "@via/types";

import type { Bounds } from "@/lib/pcb/geometry";
import { type Theme, VIEWER_COLORS } from "@/lib/pcb/palette";
import { addStroke, type StrokeGroup } from "@/lib/pcb/render-model";
import type { Region } from "@/lib/pcb/overlay";
import { drawLayers, drawPours, drawRegion, type LayerOptions } from "@/lib/pcb/renderer";
import type { Viewport } from "@/lib/pcb/viewport";

import type { Missing } from "./connectivity";
import type { Drawing } from "./drawing";
import type { Handle } from "./editor";
import { drawText } from "./labels";
import { circleOf, type LiveBoard } from "./live-board";
import type { Motion } from "./motion";
import type { Leg } from "./route";
import type { Routing } from "./routing";
import { KIND, type Pour, SHAPE, type Scene } from "./scene";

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
      case SHAPE.area:
      case SHAPE.polyline:
        for (const p of s.shape[i] === SHAPE.area ? [fills, stroke(2 * g[a]!)] : [stroke(2 * g[a]!)]) {
          p.moveTo(g[a + 1]!, g[a + 2]!);
          for (let k = a + 3; k < z; k += 2) p.lineTo(g[k]!, g[k + 1]!);
        }
        break;
      case SHAPE.outline: {
        const p = stroke(0);
        for (let k = a; k < z; k += 4) {
          p.moveTo(g[k]!, g[k + 1]!);
          p.lineTo(g[k + 2]!, g[k + 3]!);
        }
        break;
      }
      case SHAPE.box:
        boxes.moveTo(g[a]!, g[a + 1]!);
        boxes.lineTo(g[a + 2]!, g[a + 1]!);
        boxes.lineTo(g[a + 2]!, g[a + 3]!);
        boxes.lineTo(g[a]!, g[a + 3]!);
        boxes.lineTo(g[a]!, g[a + 1]!);
        break;
      default:
        fills.moveTo(g[a]!, g[a + 1]!);
        for (let k = a + 2; k < z; k += 2) fills.lineTo(g[k]!, g[k + 1]!);
        fills.lineTo(g[a]!, g[a + 1]!);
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

/** Fills a group in one colour. The context must already be in board millimetres; `px` is one screen pixel, `edge` how far it goes beyond the group. */
function solid(ctx: CanvasRenderingContext2D, p: GroupPaths, color: string, alpha: number, px: number, edge = 0): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  for (const [width, path] of p.strokes) {
    ctx.lineWidth = Math.max(width, 1.5 * px) + 2 * edge;
    ctx.stroke(path);
  }
  ctx.fill(p.fills, "nonzero");
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1.5 * px + 2 * edge;
  ctx.stroke(p.fills);
  ctx.stroke(p.boxes);
}

/** A highlighted net with the copper of its zones, painted into the board itself (over the copper, under the labels). */
export function drawNet(ctx: CanvasRenderingContext2D, s: Scene, items: readonly number[], pours: readonly Pour[], vp: Viewport, dpr: number, theme: Theme): void {
  if (!items.length && !pours.length) return;
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);
  const color = VIEWER_COLORS[theme].highlight;
  ctx.fillStyle = ctx.strokeStyle = color;
  ctx.globalAlpha = 0.35; // what lies in the copper stays visible
  drawPours(ctx, pours, 1 / vp.scale);
  solid(ctx, pathsOf(s, items), color, 0.85, 1 / vp.scale);
}

const GAP_PX = 7;

/** Rings around the places where the board's outline is open. */
export function drawGaps(ctx: CanvasRenderingContext2D, gaps: readonly (readonly [number, number])[], { viewport: vp, dpr, theme }: Frame): void {
  if (!gaps.length) return;
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);
  ctx.strokeStyle = VIEWER_COLORS[theme].severity.high;
  ctx.lineWidth = 2 / vp.scale;
  ctx.beginPath();
  for (const [x, y] of gaps) {
    ctx.moveTo(x + GAP_PX / vp.scale, y);
    ctx.arc(x, y, GAP_PX / vp.scale, 0, Math.PI * 2);
  }
  ctx.stroke();
}

/** A missing connection that is shorter than this on screen is marked with a cross. */
const MIN_LINE_PX = 5;

/** Lines between places that have to be connected. `net`: the highlighted one, whose lines stand out. */
export function drawMissing(ctx: CanvasRenderingContext2D, missing: Iterable<Pick<Missing, "net" | "apart"> & { from: Point; to: Point }>, net: number | null, { viewport: vp, dpr, theme }: Frame): void {
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);
  const px = 1 / vp.scale;
  const paths = { apart: new Path2D(), net: new Path2D(), other: new Path2D() };
  for (const { from, to, net: of, apart } of missing) {
    const path = paths[apart ? "apart" : of === net ? "net" : "other"];
    path.moveTo(from.x, from.y);
    path.lineTo(to.x, to.y);
    if (Math.hypot(to.x - from.x, to.y - from.y) >= MIN_LINE_PX * px) continue;
    for (const d of [MIN_LINE_PX * px, -MIN_LINE_PX * px]) {
      path.moveTo(from.x - d, from.y - MIN_LINE_PX * px);
      path.lineTo(from.x + d, from.y + MIN_LINE_PX * px);
    }
  }
  const colors = VIEWER_COLORS[theme];
  const line = (path: Path2D, color: string, alpha: number, width: number) => {
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = width * px;
    ctx.stroke(path);
  };
  line(paths.other, colors.missing, net === null ? 0.75 : 0.2, 1);
  line(paths.net, colors.highlight, 1, 1.5);
  line(paths.apart, colors.severity.high, 1, 1.75);
  ctx.globalAlpha = 1;
}

/** Where the finding is that somebody looks at. Drawn over the selection. */
export function drawMark(ctx: CanvasRenderingContext2D, mark: Region, frame: Frame): void {
  drawRegion(ctx, mark, VIEWER_COLORS[frame.theme], begin(ctx, frame, true));
}

/** What is different on one of two boards. */
export interface Side {
  which: "older" | "newer";
  scene: Scene;
  items: readonly number[];
  /** Different too, but not what somebody looks at. */
  others: readonly number[];
}

/**
 * What is different between two boards: solid as it is on the newer one, and pale with a broken line as it was on the
 * older one, so the two aren't told apart by colour alone.
 */
export function drawDifferences(ctx: CanvasRenderingContext2D, sides: readonly Side[], frame: Frame): void {
  const px = begin(ctx, frame);
  ctx.lineCap = ctx.lineJoin = "round";
  const draw = ({ which, scene }: Side, items: readonly number[], strength: number) => {
    if (!items.length) return;
    const { fills, strokes, boxes } = pathsOf(scene, items);
    const old = which === "older";
    ctx.strokeStyle = ctx.fillStyle = VIEWER_COLORS[frame.theme][which];
    ctx.globalAlpha = (old ? 0.3 : 0.75) * strength;
    for (const [width, path] of strokes) {
      ctx.lineWidth = Math.max(width, 1.5 * px);
      ctx.stroke(path);
    }
    ctx.fill(fills, "nonzero");
    ctx.globalAlpha = strength;
    ctx.lineWidth = 1.5 * px;
    if (old) ctx.setLineDash([5 * px, 4 * px]);
    for (const path of old ? [fills, boxes, ...strokes.values()] : [fills, boxes]) ctx.stroke(path);
    ctx.setLineDash([]);
  };
  // The older ones over the newer ones: their lines leave those to be seen.
  const order = [...sides].sort((a, b) => a.which.localeCompare(b.which));
  for (const side of order) draw(side, side.others, 0.25);
  for (const side of order) draw(side, side.items, 1);
  ctx.globalAlpha = 1;
}

const MOVE_PX = 3;

/** Where the parts of a proposal come from and where they go: a broken line from the one place to the other, with a dot at its end. Drawn over the selection. */
export function drawMoves(ctx: CanvasRenderingContext2D, moves: readonly { from: Point; to: Point }[], frame: Frame): void {
  const px = begin(ctx, frame, true);
  ctx.strokeStyle = ctx.fillStyle = VIEWER_COLORS[frame.theme].label; // tracks and the selection can have any other colour
  ctx.lineWidth = 1.25 * px;
  ctx.setLineDash([4 * px, 3 * px]);
  ctx.beginPath();
  for (const { from, to } of moves) {
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  for (const { to } of moves) {
    ctx.moveTo(to.x + MOVE_PX * px, to.y);
    ctx.arc(to.x, to.y, MOVE_PX * px, 0, Math.PI * 2);
  }
  ctx.fill();
}

const HANDLE_PX = 4;

/** Where the selected object can be taken hold of: a square for a corner or end, a small one for an edge. Those with less room than `room` mm to the next one are left out. Drawn over the selection. */
export function drawHandles(ctx: CanvasRenderingContext2D, handles: readonly Handle[], room: number, frame: Frame): void {
  const px = begin(ctx, frame, true);
  const colors = VIEWER_COLORS[frame.theme];
  ctx.fillStyle = colors.background;
  ctx.strokeStyle = colors.selection;
  ctx.lineWidth = 1.5 * px;
  for (const { at: { x, y }, grip, room: own } of handles) {
    if (own < room) continue;
    const r = (typeof grip !== "string" && grip.what === "edge" ? HANDLE_PX / 2 : HANDLE_PX) * px;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    ctx.strokeRect(x - r, y - r, 2 * r, 2 * r);
  }
}

/** Pads narrower than this on screen would vanish under an outline. */
const MIN_OUTLINED_PX = 6;

/** `pads`: the selected components' pads, outlined (or tinted when tiny) so the part reads as selected. `keep`: draws over what is on the canvas already. */
export function drawSelection(ctx: CanvasRenderingContext2D, s: Scene, items: readonly number[], pads: readonly number[], frame: Frame, keep = false): void {
  const px = begin(ctx, frame, keep);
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

/** What is being carried, as it will look on the board, with the copper that follows it. */
export function drawCarried(ctx: CanvasRenderingContext2D, move: Motion, frame: Frame, options: LayerOptions): void {
  const px = begin(ctx, frame);
  const colors = VIEWER_COLORS[frame.theme];
  const copper = move.copper();
  if (copper) drawLayers(ctx, copper, options);
  const rigid = move.rigid();
  if (!rigid) return;
  const { drawing, boxes } = rigid;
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

/** The track or via that is being drawn, as it will look on the board, and what is wrong with it. */
export function drawRoute(ctx: CanvasRenderingContext2D, live: LiveBoard, { route, spot }: Routing, clearance: (net: number) => number, frame: Frame, options: LayerOptions): void {
  const px = begin(ctx, frame);
  const colors = VIEWER_COLORS[frame.theme];
  ctx.lineCap = "round";
  const vias = route ? [...route.vias, ...(route.via === null ? [] : [{ ...route.end, ...route.style.via }])] : spot ? [{ ...spot, ...spot.size }] : [];
  const pending = route ? route.via !== null : spot !== null;
  const line = ({ start, end }: Pick<Leg, "start" | "end">, width: number) => {
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
  };
  // Not a line without length: a canvas doesn't draw those.
  const dot = ({ x, y }: Point, diameter: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, diameter / 2, 0, Math.PI * 2);
    ctx.fill();
  };

  // How far other copper has to keep away.
  const space = 2 * clearance(route?.net ?? spot?.net ?? -1);
  ctx.strokeStyle = colors.gridMajor;
  for (const leg of route?.path ?? []) line(leg, leg.width + space);
  if (pending) dot(vias.at(-1)!, vias.at(-1)!.diameter + space, colors.gridMajor);

  const strokes = new Map<string, Map<number, StrokeGroup>>();
  for (const { layer, width, start, end } of route ? [...route.legs, ...route.path] : []) {
    if (!strokes.has(layer)) strokes.set(layer, new Map());
    addStroke(strokes.get(layer)!, width, [start.x, start.y, end.x, end.y]);
  }
  drawLayers(ctx, live.drawable({ tracks: new Map([...strokes].map(([layer, groups]) => [layer, [...groups.values()]])), vias: vias.map(circleOf) }), options);

  // Not told by colour alone, as copper can be red too: what is in the way gets an edge, a track that can't go there is dashed, a via crossed.
  const conflicts = route ? [...route.conflicts, route.viaConflict] : [spot?.conflict];
  const inTheWay = traceObjects(live.scene, conflicts.flatMap((c) => c?.object ?? []));
  solid(ctx, inTheWay, colors.label, 1, px, 1.5 * px);
  solid(ctx, inTheWay, colors.severity.critical, 1, px);
  route?.path.forEach((leg, k) => {
    if (!route.conflicts[k]) return;
    const width = Math.max(leg.width, 2 * px);
    ctx.strokeStyle = colors.severity.critical;
    line(leg, width);
    ctx.strokeStyle = colors.background;
    ctx.lineCap = "butt";
    ctx.setLineDash([4 * px, 6 * px]);
    line(leg, width);
    ctx.setLineDash([]);
    ctx.lineCap = "round";
  });
  if (pending && (route ? route.viaConflict : spot!.conflict)) {
    const { x, y, diameter } = vias.at(-1)!;
    const r = diameter / 4;
    dot({ x, y }, diameter, colors.severity.critical);
    ctx.strokeStyle = colors.background;
    for (const d of [r, -r]) line({ start: { x: x - r, y: y - d }, end: { x: x + r, y: y + d } }, Math.max(r / 2, 1.5 * px));
  }

  const guide = route?.guide;
  if (!route || !guide) return;
  ctx.strokeStyle = colors.highlight;
  ctx.setLineDash([4 * px, 4 * px]);
  line({ start: route.end, end: guide }, px);
  ctx.setLineDash([]);
}

/** What the tools for shapes and texts are drawing, as it will look on the board, and the corners that it has so far. */
export function drawShape(ctx: CanvasRenderingContext2D, live: LiveBoard, { preview: { own, path, closes }, corners }: Drawing, frame: Frame, options: LayerOptions): void {
  const px = begin(ctx, frame);
  const colors = VIEWER_COLORS[frame.theme];
  if (own.length) drawLayers(ctx, live.drawable({ own }), options);
  ctx.strokeStyle = colors.selection;
  ctx.fillStyle = colors.background;
  ctx.lineWidth = 1.5 * px;
  ctx.beginPath();
  path.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.stroke();
  corners.forEach(([x, y], k) => {
    const r = (k ? HANDLE_PX / 2 : closes ? 1.5 * HANDLE_PX : HANDLE_PX) * px;
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    ctx.strokeRect(x - r, y - r, 2 * r, 2 * r);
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
