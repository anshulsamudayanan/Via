/**
 * Canvas 2D renderer for the board viewer.
 *
 * Geometry is traced once into cached Path2D objects (per layer, per stroke
 * width), so panning and zooming only re-play a handful of paths per frame,
 * even for boards with hundreds of thousands of tracks. Everything is drawn in
 * board millimetres under a single transform; hairlines get a 1 px minimum.
 */

import type { Side } from "@via/types";

import type { ResolvedOverlay } from "./overlay";
import { layerColor, type Theme, VIEWER_COLORS, type ViewerColors } from "./palette";
import type { Circle, Drawings, Holes, LayerPrims, PartShapes, RenderComponent, RenderModel, StrokeGroup } from "./render-model";
import type { Viewport } from "./viewport";

export interface ObjectToggles {
  tracks: boolean;
  pads: boolean;
  vias: boolean;
  zones: boolean;
}

export interface DrawOptions {
  viewport: Viewport;
  width: number;
  height: number;
  dpr: number;
  theme: Theme;
  visibleLayers: ReadonlySet<string>;
  show: ObjectToggles;
  selected: RenderComponent | null;
  /** Finding regions and highlighted components/nets, drawn above everything else. */
  overlay?: ResolvedOverlay | null;
  /** Drawn on the background, under the board (Studio's grid). Coordinates are board millimetres. */
  underlay?: (ctx: CanvasRenderingContext2D) => void;
  /** Layer brought to the front of the stack. */
  activeLayer?: string | null;
  /** Opacity factor (0 to 1) for everything but the active layer and the board outline; vias follow it too. */
  dim?: number;
  /** Dim the active layer as well (a highlighted net stands out from all of it). */
  dimActive?: boolean;
}

interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  closePath(): void;
}

function traceSegments(sink: PathSink, flat: readonly number[]): void {
  for (let i = 0; i < flat.length; i += 4) {
    sink.moveTo(flat[i]!, flat[i + 1]!);
    sink.lineTo(flat[i + 2]!, flat[i + 3]!);
  }
}

function tracePolyline(sink: PathSink, flat: readonly number[], close: boolean): void {
  if (flat.length < 4) return;
  sink.moveTo(flat[0]!, flat[1]!);
  for (let i = 2; i < flat.length; i += 2) sink.lineTo(flat[i]!, flat[i + 1]!);
  if (close) sink.closePath();
}

function traceCircle(sink: PathSink, c: Circle): void {
  sink.moveTo(c.x + c.r, c.y);
  sink.arc(c.x, c.y, c.r, 0, Math.PI * 2);
}

// ------------------------------------------------------------------ path cache

/** Traces each source object once. An edit replaces the object in the model, and its path goes with it. */
function traced<K extends object, V>(trace: (source: K) => V): (source: K) => V {
  const cache = new WeakMap<K, V>();
  return (source) => {
    let v = cache.get(source);
    if (v === undefined) cache.set(source, (v = trace(source)));
    return v;
  };
}

const strokePath = traced((g: StrokeGroup) => {
  const path = new Path2D();
  traceSegments(path, g.segments);
  for (const poly of g.polylines) tracePolyline(path, poly, false);
  return path;
});

const polygonPath = traced((polygons: number[][]) => {
  const path = new Path2D();
  for (const p of polygons) tracePolyline(path, p, true);
  return path;
});

const padPath = traced((parts: PartShapes) => {
  const path = new Path2D();
  for (const p of parts.padPolygons) tracePolyline(path, p, true);
  for (const c of parts.padCircles) traceCircle(path, c);
  return path;
});

const circlePaths = traced((circles: Circle[]) => {
  const filled = new Path2D();
  const byWidth = new Map<number, Path2D>();
  for (const c of circles) {
    if (c.width === 0) traceCircle(filled, c);
    else {
      let p = byWidth.get(c.width);
      if (!p) byWidth.set(c.width, (p = new Path2D()));
      traceCircle(p, c);
    }
  }
  return { filled, stroked: [...byWidth] };
});

const viaPaths = traced((vias: Circle[]) => {
  const copper = new Path2D();
  const holes = new Path2D();
  for (const v of vias) {
    traceCircle(copper, v);
    traceCircle(holes, { x: v.x, y: v.y, r: v.width, width: 0 });
  }
  return { copper, holes };
});

const holePath = traced((h: Holes) => {
  const path = new Path2D();
  for (const c of h.circles) traceCircle(path, c);
  for (const p of h.polygons) tracePolyline(path, p, true);
  return path;
});

// ------------------------------------------------------------------ drawing

/** Sides that count as visible for selection: any visible layer on that side. */
export function visibleSides(model: RenderModel, visibleLayers: ReadonlySet<string>): Set<Side> {
  const sides = new Set<Side>();
  for (const l of model.layers) if (visibleLayers.has(l.name) && (l.side === "top" || l.side === "bottom")) sides.add(l.side);
  return sides;
}

function paint(ctx: CanvasRenderingContext2D, layer: LayerPrims, theme: Theme): void {
  ctx.strokeStyle = ctx.fillStyle = layerColor(layer.name, layer.kind, layer.side, layer.innerIndex, theme);
}

function drawStrokes(ctx: CanvasRenderingContext2D, groups: StrokeGroup[], px: number): void {
  for (const g of groups) {
    ctx.lineWidth = Math.max(g.width, px);
    ctx.stroke(strokePath(g));
  }
}

function drawShapes(ctx: CanvasRenderingContext2D, d: Drawings, px: number): void {
  drawStrokes(ctx, d.strokes, px);
  if (d.fills.length) ctx.fill(polygonPath(d.fills), "evenodd");
  if (!d.circles.length) return;
  const { filled, stroked } = circlePaths(d.circles);
  ctx.fill(filled);
  for (const [width, path] of stroked) {
    ctx.lineWidth = Math.max(width, px);
    ctx.stroke(path);
  }
}

function drawParts(ctx: CanvasRenderingContext2D, parts: PartShapes, pads: boolean, px: number): void {
  if (pads && (parts.padPolygons.length || parts.padCircles.length)) ctx.fill(padPath(parts), "nonzero");
  drawShapes(ctx, parts, px);
}

function drawVias(ctx: CanvasRenderingContext2D, vias: Circle[], colors: ViewerColors): void {
  const { copper, holes } = viaPaths(vias);
  ctx.fillStyle = colors.via;
  ctx.fill(copper);
  ctx.fillStyle = colors.hole;
  ctx.fill(holes);
}

export function drawBoard(ctx: CanvasRenderingContext2D, model: RenderModel, opts: DrawOptions): void {
  const { viewport: vp, dpr, theme } = opts;
  const colors = VIEWER_COLORS[theme];
  const px = 1 / vp.scale; // one CSS pixel in millimetres

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = colors.background;
  ctx.fillRect(0, 0, opts.width, opts.height);
  ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty);

  opts.underlay?.(ctx);
  drawLayers(ctx, model, opts);

  const sel = opts.selected;
  if (sel) {
    const b = sel.bbox;
    const pad = 4 * px;
    ctx.fillStyle = colors.selectionFill;
    ctx.fillRect(b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad);
    ctx.strokeStyle = colors.selection;
    ctx.lineWidth = 1.5 * px;
    ctx.strokeRect(b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad);
    ctx.lineWidth = 1.25 * px;
    ctx.beginPath();
    for (const { polygon, circle } of sel.pads) {
      if (polygon) tracePolyline(ctx, polygon, true);
      if (circle) traceCircle(ctx, circle);
    }
    ctx.stroke();
  }
  if (opts.overlay) drawOverlay(ctx, opts.overlay, colors, px);
}

export type LayerOptions = Pick<DrawOptions, "viewport" | "theme" | "visibleLayers" | "show" | "activeLayer" | "dim" | "dimActive">;

/** The layers of a model, back to front. The context must already be in board millimetres. */
export function drawLayers(ctx: CanvasRenderingContext2D, model: Pick<RenderModel, "layers" | "vias" | "holes">, opts: LayerOptions): void {
  const { theme } = opts;
  const colors = VIEWER_COLORS[theme];
  const px = 1 / opts.viewport.scale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const dim = opts.dim ?? 1;
  const active = opts.activeLayer ? model.layers.find((l) => l.name === opts.activeLayer) : undefined;
  const ordered = active ? [...model.layers.filter((l) => l !== active), active] : model.layers;
  let anyCopperVisible = false;
  for (const layer of ordered) {
    if (!opts.visibleLayers.has(layer.name)) continue;
    paint(ctx, layer, theme);
    const copper = layer.kind === "copper";
    const strength = layer.kind === "edge" || (layer === active && !opts.dimActive) ? 1 : dim;
    if (copper) anyCopperVisible = true;

    if (copper && opts.show.zones && layer.zones.length) {
      ctx.globalAlpha = 0.12 * strength;
      ctx.fill(polygonPath(layer.zones), "evenodd");
    }
    ctx.globalAlpha = (copper ? 0.85 : 0.9) * strength;
    if (!copper || opts.show.tracks) drawStrokes(ctx, layer.tracks, px);
    drawShapes(ctx, layer.drawings, px);
    drawParts(ctx, layer.parts, copper && opts.show.pads, px);
  }
  ctx.globalAlpha = active && !opts.dimActive ? 1 : dim; // vias and holes are in the active layer too

  if (anyCopperVisible && opts.show.vias && model.vias.length) drawVias(ctx, model.vias, colors);
  if (anyCopperVisible && opts.show.pads) {
    ctx.fillStyle = colors.hole;
    ctx.fill(holePath(model.holes), "nonzero");
  }
  ctx.globalAlpha = 1;
}

function drawOverlay(ctx: CanvasRenderingContext2D, o: ResolvedOverlay, colors: ViewerColors, px: number): void {
  if (o.net) {
    ctx.strokeStyle = colors.highlight;
    ctx.fillStyle = colors.highlight;
    ctx.globalAlpha = 0.9;
    const s = o.net.segments;
    for (let i = 0; i < s.length; i += 5) {
      ctx.lineWidth = Math.max(s[i + 4]!, 2 * px);
      ctx.beginPath();
      ctx.moveTo(s[i]!, s[i + 1]!);
      ctx.lineTo(s[i + 2]!, s[i + 3]!);
      ctx.stroke();
    }
    ctx.beginPath();
    for (const c of o.net.circles) traceCircle(ctx, c);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  for (const c of o.components) {
    const b = c.bbox;
    const pad = 3 * px;
    ctx.fillStyle = colors.highlightFill;
    ctx.fillRect(b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad);
    ctx.strokeStyle = colors.highlight;
    ctx.lineWidth = 1.5 * px;
    ctx.strokeRect(b.minX - pad, b.minY - pad, b.maxX - b.minX + 2 * pad, b.maxY - b.minY + 2 * pad);
  }
  for (const r of o.regions) {
    const color = colors.severity[r.severity];
    const pad = 6 * px; // keep zero-size regions (a point) visible
    const x = r.bbox.min_x - pad;
    const y = r.bbox.min_y - pad;
    const w = r.bbox.max_x - r.bbox.min_x + 2 * pad;
    const h = r.bbox.max_y - r.bbox.min_y + 2 * pad;
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * px;
    ctx.setLineDash([6 * px, 4 * px]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    if (r.points?.length) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (const p of r.points) traceCircle(ctx, { x: p.x, y: p.y, r: 3 * px, width: 0 });
      ctx.fill();
    }
  }
}
